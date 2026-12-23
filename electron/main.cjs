/**
 * PayrollAO - Simplified WebSocket Architecture
 * 
 * Server mode: Opens payroll.db, runs WebSocket server on WS_PORT
 * Client mode: No direct DB access, routes all operations via WebSocket to server
 * 
 * Configuration via C:\PayrollAO\IP file:
 *   Server: C:\PayrollAO\payroll.db (local path)
 *   Client: SERVERNAME or 10.0.0.x (server address)
 */

const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const { autoUpdater } = require('electron-updater');

// ============= AUTO-UPDATER CONFIGURATION =============
autoUpdater.autoDownload = false; // User chooses when to download
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.logger = console;
autoUpdater.logger.transports = { file: { level: 'info' } };

// GitHub provider fetches releases.atom first — often 504 on slow networks while the
// browser works fine. Generic provider reads latest.yml directly (one request).
const UPDATE_FEED_URL =
  'https://github.com/hassanmerhi1-commits/friendly-companion/releases/latest/download/';
autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_FEED_URL });
autoUpdater.requestHeaders = {
  'User-Agent': 'PayrollAO-Updater',
  'Cache-Control': 'no-cache',
};

function formatUpdaterError(error) {
  const msg = error?.message || String(error);
  if (msg.includes('504') || msg.includes('Gateway Time-out') || msg.includes('Gateway timeout')) {
    return (
      'GitHub demorou a responder (504). Tente novamente ou instale manualmente em: ' +
      'https://github.com/hassanmerhi1-commits/friendly-companion/releases/latest'
    );
  }
  if (msg.includes('releases.atom')) {
    return (
      'Falha ao contactar GitHub para atualizações. Instale manualmente em: ' +
      'https://github.com/hassanmerhi1-commits/friendly-companion/releases/latest'
    );
  }
  return msg;
}

// ============= CONFIGURATION =============
const INSTALL_DIR = 'C:\\PayrollAO';
const IP_FILE_PATH = path.join(INSTALL_DIR, 'IP');
const ACTIVATED_FILE_PATH = path.join(INSTALL_DIR, 'activated.txt');
const WS_PORT = 4545;
const COMPANIES_FILE_PATH = path.join(INSTALL_DIR, 'companies.json');
const { getStatus: getBuiltinAssistantStatus, chatBuiltin, saveBuiltinConfig } = require('./assistant-builtin.cjs');

// Ensure install directory exists
if (!fs.existsSync(INSTALL_DIR)) {
  try {
    fs.mkdirSync(INSTALL_DIR, { recursive: true });
  } catch (err) {
    console.error('Failed to create install directory:', err);
  }
}

// Create empty IP file if it doesn't exist (user will configure via setup screen)
const DEFAULT_DB_PATH = path.join(INSTALL_DIR, 'payroll.db');
if (!fs.existsSync(IP_FILE_PATH)) {
  try {
    fs.writeFileSync(IP_FILE_PATH, '', 'utf-8');
    console.log('Created empty IP file at:', IP_FILE_PATH);
  } catch (err) {
    console.error('Failed to create IP file:', err);
  }
}

// ============= PATH & NATIVE SQLITE HELPERS =============
function getAppRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app');
  }
  return path.join(__dirname, '..');
}

function normalizeIpFileContent(raw) {
  let content = String(raw || '').trim().replace(/^\uFEFF/, '');
  content = content.replace(/^["']|["']$/g, '');
  content = content.split(/\r?\n/)[0].trim();
  if (process.platform === 'win32') {
    content = content.replace(/\//g, '\\');
  }
  return content;
}

function isWindowsDbPath(content) {
  return /^[A-Za-z]:\\.+$/i.test(content) || /^\\\\[^\\]+\\.+/.test(content);
}

function loadBetterSqlite3() {
  try {
    return require('better-sqlite3');
  } catch (error) {
    const msg = error?.message || String(error);
    if (msg.includes('NODE_MODULE_VERSION')) {
      throw new Error(
        'Módulo SQLite incompatível com esta versão do PayrollAO. ' +
        'Instale a versão 1.0.79 ou superior (instalador completo, não patch parcial). ' +
        `Detalhe: ${msg}`
      );
    }
    if (msg.includes('better_sqlite3.node') || msg.includes('Cannot find module')) {
      throw new Error(
        'Módulo nativo da base de dados em falta. Reinstale o PayrollAO com o instalador completo. ' +
        `Detalhe: ${msg}`
      );
    }
    throw error;
  }
}

// ============= GLOBALS =============
let mainWindow = null;
/** When true, X / Alt+F4 / quit skip the "are you sure?" prompt (relaunch, updater install). */
let allowAppClose = false;
let db = null;
let dbPath = null;
let isServerMode = false;
let serverAddress = null;
let wss = null;
let wsClient = null;
let wsReconnectTimer = null;
let wsConnectingPromise = null;
let httpServer = null;
const WS_RECONNECT_DELAY = 3000;
const HTTP_PORT = 8080;

function shouldUseDevServer() {
  return !app.isPackaged && process.env.PAYROLLAO_USE_DIST !== '1';
}
const companyDatabases = new Map(); // companyId -> { db, path, name }
const wsClientCompanies = new WeakMap(); // ws client -> companyId

// ============= COMPANY REGISTRY =============
function loadCompaniesRegistry() {
  try {
    if (fs.existsSync(COMPANIES_FILE_PATH)) {
      return JSON.parse(fs.readFileSync(COMPANIES_FILE_PATH, 'utf-8'));
    }
  } catch (e) {
    console.error('[Companies] Error loading registry:', e);
  }
  return [];
}

function saveCompaniesRegistry(companies) {
  try {
    fs.writeFileSync(COMPANIES_FILE_PATH, JSON.stringify(companies, null, 2), 'utf-8');
    return true;
  } catch (e) {
    console.error('[Companies] Error saving registry:', e);
    return false;
  }
}

function getCompanyDb(companyId) {
  if (!companyId) return db;
  if (companyId === 'company-default' && db) return db;

  // Check if already open
  const entry = companyDatabases.get(companyId);
  if (entry?.db) return entry.db;
  
  // Try to open from registry
  const companies = loadCompaniesRegistry();
  const company = companies.find(c => c.id === companyId);
  if (!company) {
    console.error('[Companies] Company not found:', companyId);
    return null;
  }
  
  const fullPath = path.isAbsolute(company.dbFile)
    ? company.dbFile
    : path.join(INSTALL_DIR, company.dbFile);
  if (!fs.existsSync(fullPath)) {
    console.error('[Companies] Database file not found:', fullPath);
    return null;
  }
  
  try {
    const companyDb = openDatabase(fullPath);
    runMigrationsOn(companyDb);
    companyDatabases.set(companyId, { db: companyDb, path: fullPath, name: company.name });
    console.log(`[Companies] Opened database for ${company.name}: ${fullPath}`);
    return companyDb;
  } catch (e) {
    console.error('[Companies] Error opening database:', e);
    return null;
  }
}

function createCompany(name) {
  try {
    const companies = loadCompaniesRegistry();
    const id = 'company-' + Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
    const safeName = name.replace(/[^a-zA-Z0-9_\-\s]/g, '').replace(/\s+/g, '_').toLowerCase();
    const dbFile = `payroll-${safeName}.db`;
    const fullPath = path.join(INSTALL_DIR, dbFile);
    
    if (fs.existsSync(fullPath)) {
      return { success: false, error: 'Já existe uma base de dados com este nome' };
    }
    
    // Create the database with full schema
    const result = createNewDatabaseInternal(fullPath);
    if (!result.success) return result;
    
    // Open and run migrations
    const companyDb = openDatabase(fullPath);
    runMigrationsOn(companyDb);
    companyDatabases.set(id, { db: companyDb, path: fullPath, name });
    
    // Add to registry
    companies.push({ id, name, dbFile });
    saveCompaniesRegistry(companies);
    
    console.log(`[Companies] Created new company: ${name} (${dbFile})`);
    return { success: true, company: { id, name, dbFile } };
  } catch (e) {
    console.error('[Companies] Error creating company:', e);
    return { success: false, error: e.message };
  }
}

function ensureCompaniesRegistry() {
  const companies = loadCompaniesRegistry();

  if (!dbPath) return companies;

  const activeServerPath = path.normalize(dbPath);
  const hasSamePath = (candidatePath) => {
    if (!candidatePath) return false;
    const resolved = path.isAbsolute(candidatePath)
      ? candidatePath
      : path.join(INSTALL_DIR, candidatePath);
    return path.normalize(resolved) === activeServerPath;
  };

  let changed = false;
  let defaultCompany = companies.find(c => c.id === 'company-default');

  if (!defaultCompany) {
    defaultCompany = {
      id: 'company-default',
      name: 'Empresa Principal',
      dbFile: dbPath,
    };
    companies.unshift(defaultCompany);
    changed = true;
    console.log('[Companies] Created Empresa Principal linked to active server database');
  } else {
    // CRITICAL: Always bind Empresa Principal to the functional server DB from IP config
    if (!hasSamePath(defaultCompany.dbFile) || defaultCompany.name !== 'Empresa Principal') {
      defaultCompany.dbFile = dbPath;
      defaultCompany.name = 'Empresa Principal';
      changed = true;
      console.log('[Companies] Rebound Empresa Principal to active server database:', dbPath);
    }
  }

  // Keep opened DB mapped to company-default for fast access and consistency
  companyDatabases.set('company-default', { db, path: dbPath, name: 'Empresa Principal' });

  if (changed || companies.length === 0) {
    saveCompaniesRegistry(companies);
  }

  return companies;
}

// Helper to run migrations on a specific database without changing global db
function runMigrationsOn(targetDb) {
  const originalDb = db;
  db = targetDb;
  try {
    runMigrations();
  } finally {
    db = originalDb;
  }
}

// ============= IP FILE PARSING =============
function parseIPFile() {
  try {
    if (!fs.existsSync(IP_FILE_PATH)) {
      return { valid: false, error: 'IP file not found', path: null, isServer: false };
    }

    const content = normalizeIpFileContent(fs.readFileSync(IP_FILE_PATH, 'utf-8'));
    
    if (!content) {
      return { valid: false, error: 'IP file is empty. Configure database path.', path: null, isServer: false };
    }

    // Server mode - local path like C:\PayrollAO\payroll.db
    if (isWindowsDbPath(content)) {
      console.log('SERVER MODE: Local database path:', content);
      return { valid: true, path: content, isServer: true };
    }

    // Client mode - server name or IP (e.g., "SERVIDOR" or "10.0.0.10")
    const serverMatch = content.match(/^([A-Za-z0-9_\-\.]+)$/);
    if (serverMatch) {
      const server = serverMatch[1];
      console.log('CLIENT MODE: Will connect to server:', server);
      return { valid: true, path: null, isServer: false, serverAddress: server };
    }

    return { valid: false, error: 'Invalid format. Server: "C:\\path\\db.db", Client: "SERVERNAME"', path: null, isServer: false };
  } catch (error) {
    console.error('Error reading IP file:', error);
    return { valid: false, error: error.message, path: null, isServer: false };
  }
}

function checkDatabaseExists(dbFilePath) {
  try {
    return fs.existsSync(dbFilePath);
  } catch (error) {
    return false;
  }
}

// ============= ACTIVATION SYSTEM =============
function isAppActivated() {
  try {
    if (!fs.existsSync(ACTIVATED_FILE_PATH)) return false;
    return fs.readFileSync(ACTIVATED_FILE_PATH, 'utf-8').trim() === 'ACTIVATED';
  } catch (error) {
    return false;
  }
}

function activateApp() {
  try {
    fs.writeFileSync(ACTIVATED_FILE_PATH, 'ACTIVATED', 'utf-8');
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// ============= WEBSOCKET SERVER (SERVER MODE) =============
let actualWsPort = WS_PORT;

function startWebSocketServer() {
  if (wss) {
    console.log('[WS] Server already running');
    return { success: true, port: actualWsPort };
  }

  // Try WS_PORT first, then WS_PORT+1, +2, ... up to +10
  const MAX_PORT_ATTEMPTS = 10;
  
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
    const tryPort = WS_PORT + attempt;
    try {
      const server = new WebSocketServer({ port: tryPort, host: '0.0.0.0' });
      wss = server;
      actualWsPort = tryPort;
      
      console.log(`✅ WebSocket server running on port ${tryPort}${attempt > 0 ? ` (primary port ${WS_PORT} was in use)` : ''}`);

      wss.on('connection', (ws, req) => {
        const clientIP = req.socket.remoteAddress;
        console.log(`[WS] Client connected from ${clientIP}`);

        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            console.log(`[WS] ← ${msg.action}(${msg.table || ''}) companyId=${msg.companyId || 'none'} from ${clientIP}`);
            
            if (msg.action === 'listCompanies') {
              const companies = ensureCompaniesRegistry();
              ws.send(JSON.stringify({ success: true, data: companies, requestId: msg.requestId }));
              return;
            }
            
            if (msg.action === 'createCompany') {
              const result = createCompany(msg.name);
              ws.send(JSON.stringify({ ...result, requestId: msg.requestId }));
              return;
            }
            
            if (msg.action === 'setCompany') {
              wsClientCompanies.set(ws, msg.companyId);
              const targetDb = getCompanyDb(msg.companyId);
              if (!targetDb) {
                console.error(`[WS] ✗ setCompany FAILED: could not open database for company '${msg.companyId}' — registry:`, JSON.stringify(loadCompaniesRegistry().map(c => ({ id: c.id, name: c.name, dbFile: c.dbFile }))));
                ws.send(JSON.stringify({ success: false, error: `Database not found for company ${msg.companyId}`, requestId: msg.requestId }));
                return;
              }
              console.log(`[WS] ✓ setCompany '${msg.companyId}' OK for ${clientIP}`);
              const tables = ['employees', 'branches', 'deductions', 'payroll_periods', 'payroll_entries', 'holidays', 'absences', 'users', 'settings', 'documents', 'bulk_attendance', 'daily_attendance', 'overtime_registers', 'advance_requests', 'branch_transfers'];
              for (const table of tables) {
                try {
                  const rows = dbGetAll(table, targetDb);
                  ws.send(JSON.stringify({ type: 'db-sync', table, rows, companyId: msg.companyId }));
                  console.log(`[WS] → Sent initial ${table}: ${rows.length} rows (${msg.companyId}) to ${clientIP}`);
                } catch (e) {
                  console.error(`[WS] Error sending initial ${table}:`, e);
                }
              }
              ws.send(JSON.stringify({ success: true, requestId: msg.requestId }));
              return;
            }
            
            const response = handleDBRequest(msg);
            ws.send(JSON.stringify({ ...response, requestId: msg.requestId }));
          } catch (err) {
            console.error('[WS] Error handling message:', err);
            ws.send(JSON.stringify({ success: false, error: err.message }));
          }
        });

        ws.on('close', () => {
          console.log(`[WS] Client disconnected: ${clientIP}`);
        });

        ws.on('error', (err) => {
          console.log(`[WS] Client error: ${err.message}`);
        });
      });

      wss.on('error', (err) => {
        console.error('[WS] Server error:', err);
        wss = null;
      });

      return { success: true, port: actualWsPort };
    } catch (error) {
      if (error.code === 'EADDRINUSE') {
        console.log(`[WS] Port ${tryPort} in use, trying next...`);
        continue;
      }
      console.error('[WS] Error starting server:', error);
      return { success: false, error: error.message };
    }
  }

  console.error(`[WS] Could not find an available port (tried ${WS_PORT}-${WS_PORT + MAX_PORT_ATTEMPTS - 1})`);
  return { success: false, error: 'All WebSocket ports are in use' };
}

// Broadcast full table data to all clients (TRUE PUSH-BASED SYNC)
function broadcastTableData(table, companyId = null, targetDb = null) {
  const database = targetDb || db;
  const rows = dbGetAll(table, database);
  const message = JSON.stringify({ type: 'db-sync', table, rows, companyId });
  
  console.log(`[WS] → Broadcasting ${table}: ${rows.length} rows (company=${companyId || 'default'}) to ${wss?.clients?.size || 0} clients + local`);
  
  // Send to WebSocket clients that belong to the same company
  if (wss) {
    wss.clients.forEach(client => {
      if (client.readyState === WebSocket.OPEN) {
        const clientCompany = wsClientCompanies.get(client);
        // Send if: no company filter, or client matches, or client hasn't set company yet
        if (!companyId || !clientCompany || clientCompany === companyId) {
          client.send(message);
        }
      }
    });
  }

  // Also notify local renderer with full data
  mainWindow?.webContents.send('payroll:sync', { table, rows, companyId });
}

// Legacy notification function (kept for 'all' table broadcast on import)
function broadcastUpdate(table, action, id, companyId = null, targetDb = null) {
  if (table === 'all') {
    // Full import - broadcast all tables
    const tables = ['employees', 'branches', 'deductions', 'payroll_periods', 'payroll_entries', 'holidays', 'absences', 'users', 'settings', 'documents'];
    tables.forEach(t => broadcastTableData(t, companyId, targetDb));
    return;
  }
  
  // Normal update - broadcast full table data
  broadcastTableData(table, companyId, targetDb);
}

// ============= WEBSOCKET CLIENT (CLIENT MODE) =============
function connectToServer() {
  if (wsClient && (wsClient.readyState === WebSocket.OPEN || wsClient.readyState === WebSocket.CONNECTING)) {
    console.log('[WS] Already connected/connecting to server');
    return;
  }

  const url = `ws://${serverAddress}:${WS_PORT}`;
  console.log(`[WS] Connecting to server: ${url}`);

  try {
    wsClient = new WebSocket(url);

    wsClient.on('open', () => {
      console.log(`✅ Connected to payroll server: ${serverAddress}`);
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }

      // Tell renderer to refresh all tables now that we're connected (prevents "restart to see data")
      try {
        mainWindow?.webContents.send('payroll:updated', { table: 'all', action: 'connected' });
      } catch (e) {
        console.error('[WS] Failed to notify renderer about connection:', e);
      }
    });

    wsClient.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());

        // Handle full data sync from server (TRUE PUSH)
        if (msg.type === 'db-sync') {
          console.log(`[WS] ← db-sync: ${msg.table} (${msg.rows?.length || 0} rows)`);
          mainWindow?.webContents.send('payroll:sync', { table: msg.table, rows: msg.rows });
          return;
        }

        // Legacy: handle old notification format (for backwards compatibility)
        if (msg.type === 'db-updated') {
          console.log(`[WS] ← db-updated (legacy): ${msg.table} ${msg.action}`);
          mainWindow?.webContents.send('payroll:updated', msg);
        }
      } catch (err) {
        console.error('[WS] Error parsing message:', err);
      }
    });

    wsClient.on('close', () => {
      console.log('[WS] ❌ Lost server connection');
      wsClient = null;
      scheduleReconnect();
    });

    wsClient.on('error', (err) => {
      console.error('[WS] Connection error:', err.message);
    });
  } catch (error) {
    console.error('[WS] Failed to connect:', error);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (wsReconnectTimer) return;

  console.log(`[WS] Reconnecting in ${WS_RECONNECT_DELAY / 1000}s...`);
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    if (!isServerMode && serverAddress) {
      connectToServer();
    }
  }, WS_RECONNECT_DELAY);
}

function ensureClientConnected(timeoutMs = 10000) {
  if (wsClient && wsClient.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }

  if (!serverAddress) {
    return Promise.reject(new Error('Server address not configured'));
  }

  if (wsConnectingPromise) {
    return wsConnectingPromise;
  }

  // If we already have a socket that is CONNECTING, wait for it; otherwise create a new one.
  if (!wsClient || wsClient.readyState !== WebSocket.CONNECTING) {
    connectToServer();
  }

  const socket = wsClient;

  wsConnectingPromise = new Promise((resolve, reject) => {
    if (!socket) {
      wsConnectingPromise = null;
      reject(new Error('WebSocket not initialized'));
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Connection timeout'));
    }, timeoutMs);

    const onOpen = () => {
      console.log('[WS] ✅ ensureClientConnected: OPEN');
      cleanup();
      resolve();
    };

    const onClose = () => {
      console.log('[WS] ❌ ensureClientConnected: CLOSED');
      cleanup();
      reject(new Error('Connection closed'));
    };

    const onError = (err) => {
      console.log('[WS] ❌ ensureClientConnected: ERROR', err?.message);
      cleanup();
      reject(new Error(err?.message || 'Connection error'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      try {
        socket.off('open', onOpen);
        socket.off('close', onClose);
        socket.off('error', onError);
      } catch (e) {}
      wsConnectingPromise = null;
    };

    if (socket.readyState === WebSocket.OPEN) {
      cleanup();
      resolve();
      return;
    }

    socket.on('open', onOpen);
    socket.on('close', onClose);
    socket.on('error', onError);
  });

  return wsConnectingPromise;
}

// Send request to server and wait for response
async function sendToServer(request) {
  await ensureClientConnected();

  return new Promise((resolve, reject) => {
    if (!wsClient || wsClient.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to server'));
      return;
    }

    const requestId = Date.now().toString() + Math.random().toString(36).substr(2, 9);
    const timeout = setTimeout(() => {
      reject(new Error('Request timeout'));
    }, 30000);

    const handler = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.requestId === requestId) {
          clearTimeout(timeout);
          wsClient.off('message', handler);
          resolve(msg);
        }
      } catch (err) {
        // Ignore parse errors for broadcast messages
      }
    };

    wsClient.on('message', handler);
    wsClient.send(JSON.stringify({ ...request, requestId }));
  });
}

// ============= DATABASE REQUEST HANDLER (SERVER ONLY) =============
function handleDBRequest(request) {
  const { action, table, id, data, sql, params, companyId } = request;
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  
  if (!targetDb && companyId) {
    return { success: false, error: `Company database not found: ${companyId}` };
  }
  
  try {
    switch (action) {
      case 'ping':
        return { success: true, message: 'pong', isServer: true };
        
      case 'getAll':
        return { success: true, data: dbGetAll(table, targetDb) };
        
      case 'getById':
        return { success: true, data: dbGetById(table, id, targetDb) };
        
      case 'insert':
        return dbInsert(table, data, targetDb, companyId);
        
      case 'update':
        return dbUpdate(table, id, data, targetDb, companyId);
        
      case 'delete':
        return dbDelete(table, id, targetDb, companyId);
        
      case 'query':
        const result = dbQuery(sql, params || [], targetDb);
        if (Array.isArray(result)) {
          return { success: true, data: result };
        }
        return result;
        
      case 'export':
        return { success: true, data: dbExportAll(targetDb) };
        
      case 'import':
        return dbImportAll(data, targetDb, companyId);
        
      default:
        return { success: false, error: `Unknown action: ${action}` };
    }
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// ============= DATABASE OPERATIONS (SERVER ONLY) =============
function openDatabase(filePath) {
  try {
    const Database = loadBetterSqlite3();
    const database = new Database(filePath, { timeout: 30000 });
    
    database.pragma('journal_mode = WAL');
    database.pragma('busy_timeout = 30000');
    database.pragma('synchronous = NORMAL');
    
    return database;
  } catch (error) {
    console.error('[DB] Error opening database:', error);
    throw error;
  }
}

function dbGetAll(table, targetDb = null) {
  try {
    const database = targetDb || db;
    if (!database) return [];
    const rows = database.prepare(`SELECT * FROM ${table}`).all();
    console.log(`[DB] getAll(${table}): ${rows.length} rows`);
    return rows;
  } catch (error) {
    console.error(`[DB] Error getting all from ${table}:`, error);
    return [];
  }
}

function dbGetById(table, id, targetDb = null) {
  try {
    const database = targetDb || db;
    if (!database) return null;
    return database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  } catch (error) {
    console.error(`[DB] Error getting ${id} from ${table}:`, error);
    return null;
  }
}

/** Branding keys that must never be wiped by empty client writes */
const PROTECTED_SETTINGS_KEYS = new Set(['companyName', 'companyLogo', 'nif']);

function getTableColumnSet(database, table) {
  try {
    const info = database.prepare(`PRAGMA table_info(${table})`).all();
    return new Set(info.map((c) => c.name));
  } catch {
    return null;
  }
}

/** Drop keys the current schema does not have (safe client→older-server rollout). */
function filterRowToTableColumns(database, table, data) {
  if (!data || typeof data !== 'object') return data;
  const cols = getTableColumnSet(database, table);
  if (!cols) return data;
  const filtered = {};
  for (const [key, value] of Object.entries(data)) {
    if (cols.has(key)) filtered[key] = value;
  }
  return filtered;
}

function dbInsert(table, data, targetDb = null, companyId = null) {
  try {
    const database = targetDb || db;
    if (!database) return { success: false, error: 'Database not connected' };

    // Ironclad: refuse empty overwrite of company name / logo / NIF
    if (table === 'settings' && data && PROTECTED_SETTINGS_KEYS.has(data.key)) {
      const incoming = String(data.value ?? '').trim();
      if (!incoming) {
        try {
          const existing = database.prepare('SELECT value FROM settings WHERE key = ?').get(data.key);
          const prev = existing ? String(existing.value ?? '').trim() : '';
          if (prev) {
            console.warn(`[DB] Refused empty overwrite of settings.${data.key} (kept ${prev.length} chars)`);
            return { success: true, changes: 0, skipped: true, reason: 'protected_settings_empty_overwrite' };
          }
        } catch (guardErr) {
          console.warn('[DB] settings protect check failed:', guardErr?.message || guardErr);
        }
      }
    }

    const row = filterRowToTableColumns(database, table, data);
    const keys = Object.keys(row);
    const values = Object.values(row);
    const placeholders = keys.map(() => '?').join(', ');
    
    const stmt = database.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`);
    const result = stmt.run(...values);
    
    database.pragma('wal_checkpoint(TRUNCATE)');
    
    console.log(`[DB] Inserted into ${table}, changes: ${result.changes}`);
    broadcastUpdate(table, 'insert', data.id, companyId, database);
    
    return { success: true, changes: result.changes };
  } catch (error) {
    console.error(`[DB] Error inserting into ${table}:`, error);
    return { success: false, error: error.message };
  }
}

function dbUpdate(table, id, data, targetDb = null, companyId = null) {
  try {
    const database = targetDb || db;
    if (!database) return { success: false, error: 'Database not connected' };

    const row = filterRowToTableColumns(database, table, data);
    const updates = Object.keys(row).map(key => `${key} = ?`).join(', ');
    const values = [...Object.values(row), id];
    
    const stmt = database.prepare(`UPDATE ${table} SET ${updates}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`);
    const result = stmt.run(...values);
    
    database.pragma('wal_checkpoint(TRUNCATE)');
    
    console.log(`[DB] Updated ${table} id=${id}, changes: ${result.changes}`);
    broadcastUpdate(table, 'update', id, companyId, database);
    
    return { success: true, changes: result.changes };
  } catch (error) {
    console.error(`[DB] Error updating ${table}:`, error);
    return { success: false, error: error.message };
  }
}

function dbDelete(table, id, targetDb = null, companyId = null) {
  try {
    const database = targetDb || db;
    if (!database) return { success: false, error: 'Database not connected' };
    
    const stmt = database.prepare(`DELETE FROM ${table} WHERE id = ?`);
    const result = stmt.run(id);
    
    database.pragma('wal_checkpoint(TRUNCATE)');
    
    console.log(`[DB] Deleted from ${table} id=${id}, changes: ${result.changes}`);
    broadcastUpdate(table, 'delete', id, companyId, database);
    
    return { success: true, changes: result.changes };
  } catch (error) {
    console.error(`[DB] Error deleting from ${table}:`, error);
    return { success: false, error: error.message };
  }
}

function dbQuery(sql, params = [], targetDb = null) {
  try {
    const database = targetDb || db;
    if (!database) return { success: false, error: 'Database not connected' };
    const stmt = database.prepare(sql);
    if (sql.trim().toUpperCase().startsWith('SELECT')) {
      return stmt.all(...params);
    } else {
      return stmt.run(...params);
    }
  } catch (error) {
    console.error('[DB] Error executing query:', error);
    return { success: false, error: error.message };
  }
}

function dbExportAll(targetDb = null) {
  try {
    const database = targetDb || db;
    if (!database) return null;
    return {
      employees: dbGetAll('employees', database),
      branches: dbGetAll('branches', database),
      deductions: dbGetAll('deductions', database),
      payroll_periods: dbGetAll('payroll_periods', database),
      payroll_entries: dbGetAll('payroll_entries', database),
      holidays: dbGetAll('holidays', database),
      absences: dbGetAll('absences', database),
      users: dbGetAll('users', database),
      settings: dbGetAll('settings', database),
      documents: dbGetAll('documents', database),
      exportedAt: new Date().toISOString(),
    };
  } catch (error) {
    console.error('[DB] Error exporting data:', error);
    return null;
  }
}

function dbImportAll(data, targetDb = null, companyId = null) {
  try {
    const database = targetDb || db;
    if (!database) return { success: false, error: 'Database not connected' };
    
    const tables = [
      'employees', 'branches', 'deductions', 'payroll_periods',
      'payroll_entries', 'holidays', 'absences', 'users', 'settings', 'documents',
    ];

    database.exec('BEGIN TRANSACTION');

    for (const table of tables) {
      if (data[table] && Array.isArray(data[table])) {
        database.exec(`DELETE FROM ${table}`);
        for (const row of data[table]) {
          const keys = Object.keys(row);
          const values = Object.values(row);
          const placeholders = keys.map(() => '?').join(', ');
          database.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`).run(...values);
        }
      }
    }

    database.exec('COMMIT');
    broadcastUpdate('all', 'import', null, companyId, database);
    return { success: true };
  } catch (error) {
    try { (targetDb || db).exec('ROLLBACK'); } catch (e) {}
    console.error('[DB] Error importing data:', error);
    return { success: false, error: error.message };
  }
}

// ============= DATABASE INITIALIZATION =============
function initDatabase() {
  const ipConfig = parseIPFile();
  
  if (!ipConfig.valid) {
    console.log('IP file not configured:', ipConfig.error);
    return { success: false, error: ipConfig.error, needsConfig: true };
  }

  if (!ipConfig.isServer) {
    // Client mode - connect to server via WebSocket
    isServerMode = false;
    serverAddress = ipConfig.serverAddress;
    dbPath = null;
    console.log('CLIENT MODE: Will connect to', serverAddress);
    connectToServer();
    return { success: true, mode: 'client', serverAddress };
  }

  // Server mode - open local database and start WebSocket server
  dbPath = ipConfig.path;
  isServerMode = true;
  serverAddress = null;

  // Auto-create database if it doesn't exist (first run)
  if (!checkDatabaseExists(dbPath)) {
    console.log('Database not found at:', dbPath, '- Creating automatically...');
    const createResult = createNewDatabaseInternal(dbPath);
    if (!createResult.success) {
      return { 
        success: false, 
        error: `Erro ao criar base de dados: ${createResult.error}`, 
        needsDatabase: true 
      };
    }
    console.log('Database created successfully at:', dbPath);
  }

  try {
    if (db) {
      try { db.close(); } catch (e) {}
      db = null;
    }

    db = openDatabase(dbPath);
    runMigrations();
    
    // Initialize companies registry (auto-registers existing db as first company)
    ensureCompaniesRegistry();
    
    startWebSocketServer();
    if (!shouldUseDevServer()) {
      startHTTPServer();
    } else {
      console.log('[Dev] HTTP server skipped (Vite uses port 8080)');
    }

    console.log('SERVER MODE: Connected to database at:', dbPath);
    return { success: true, mode: 'server', path: dbPath, wsPort: actualWsPort };
  } catch (error) {
    console.error('Error initializing database:', error);
    return { success: false, error: error.message };
  }
}

// Internal function to create database at a specific path (used for auto-creation)
function createNewDatabaseInternal(targetPath) {
  try {
    const parentDir = path.dirname(targetPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const Database = loadBetterSqlite3();
    const newDb = new Database(targetPath);
    
    newDb.pragma('journal_mode = WAL');
    newDb.pragma('busy_timeout = 30000');
    newDb.pragma('synchronous = NORMAL');
    
    // Create all tables
    newDb.exec(`
      CREATE TABLE IF NOT EXISTS employees (
        id TEXT PRIMARY KEY,
        employee_number TEXT,
        name TEXT NOT NULL,
        position TEXT,
        department TEXT,
        category TEXT DEFAULT 'other',
        branch_id TEXT,
        hire_date TEXT,
        birth_date TEXT,
        contract_type TEXT DEFAULT 'permanent',
        contract_end_date TEXT,
        base_salary REAL DEFAULT 0,
        payment_method TEXT DEFAULT 'bank_transfer',
        bank_name TEXT,
        bank_account TEXT,
        iban TEXT,
        nif TEXT,
        social_security TEXT,
        bi TEXT,
        address TEXT,
        phone TEXT,
        email TEXT,
        emergency_contact TEXT,
        emergency_phone TEXT,
        nationality TEXT,
        gender TEXT,
        marital_status TEXT,
        photo TEXT,
        status TEXT DEFAULT 'active',
        notes TEXT,
        family_allowance REAL DEFAULT 0,
        monthly_bonus REAL DEFAULT 0,
        holiday_subsidy REAL DEFAULT 0,
        meal_allowance REAL DEFAULT 0,
        transport_allowance REAL DEFAULT 0,
        other_allowances REAL DEFAULT 0,
        is_retired INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS branches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        code TEXT,
        province TEXT,
        city TEXT,
        address TEXT,
        phone TEXT,
        email TEXT,
        manager_id TEXT,
        pin TEXT,
        is_headquarters INTEGER DEFAULT 0,
        is_active INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS deductions (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        type TEXT NOT NULL,
        description TEXT,
        total_amount REAL,
        amount REAL DEFAULT 0,
        date TEXT,
        payroll_period_id TEXT,
        is_applied INTEGER DEFAULT 0,
        is_fully_paid INTEGER DEFAULT 0,
        installments INTEGER,
        installments_paid INTEGER DEFAULT 0,
        remaining_amount REAL,
        current_installment INTEGER,
        created_by TEXT,
        created_by_name TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS payroll_periods (
        id TEXT PRIMARY KEY,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        type TEXT DEFAULT 'monthly',
        start_date TEXT,
        end_date TEXT,
        status TEXT DEFAULT 'draft',
        total_gross REAL DEFAULT 0,
        total_net REAL DEFAULT 0,
        total_deductions REAL DEFAULT 0,
        total_employer_costs REAL DEFAULT 0,
        processed_at TEXT,
        approved_at TEXT,
        paid_at TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS payroll_entries (
        id TEXT PRIMARY KEY,
        period_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        employee_name TEXT,
        employee_position TEXT,
        employee_department TEXT,
        branch_id TEXT,
        contract_type TEXT,
        base_salary REAL DEFAULT 0,
        gross_salary REAL DEFAULT 0,
        net_salary REAL DEFAULT 0,
        irt REAL DEFAULT 0,
        inss_employee REAL DEFAULT 0,
        inss_employer REAL DEFAULT 0,
        total_deductions REAL DEFAULT 0,
        total_bonuses REAL DEFAULT 0,
        subsidy_alimentacao REAL DEFAULT 0,
        subsidy_transporte REAL DEFAULT 0,
        other_allowances REAL DEFAULT 0,
        subsidy_ferias REAL DEFAULT 0,
        subsidy_natal REAL DEFAULT 0,
        overtime_amount REAL DEFAULT 0,
        absence_days INTEGER DEFAULT 0,
        absence_deduction REAL DEFAULT 0,
        other_deductions TEXT,
        other_bonuses TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS holidays (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        year INTEGER NOT NULL,
        days_used INTEGER DEFAULT 0,
        start_date TEXT,
        end_date TEXT,
        subsidy_paid INTEGER DEFAULT 0,
        subsidy_paid_month INTEGER,
        subsidy_paid_year INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        name TEXT,
        role TEXT DEFAULT 'viewer',
        custom_permissions TEXT,
        is_active INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS absences (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT DEFAULT 'pending',
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        days INTEGER DEFAULT 1,
        reason TEXT,
        document_path TEXT,
        justified_at TEXT,
        justification_document TEXT,
        justification_notes TEXT,
        approved_by TEXT,
        approved_at TEXT,
        rejection_reason TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        employee_id TEXT,
        name TEXT NOT NULL,
        type TEXT,
        file_path TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS disciplinary_records (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT DEFAULT 'pendente',
        date TEXT,
        description TEXT,
        duration INTEGER,
        created_by TEXT,
        resolution TEXT,
        resolution_date TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS terminations (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        employee_name TEXT,
        termination_date TEXT,
        reason TEXT,
        reason_details TEXT,
        years_of_service REAL DEFAULT 0,
        final_base_salary REAL DEFAULT 0,
        severance_pay REAL DEFAULT 0,
        proportional_leave REAL DEFAULT 0,
        proportional_13th REAL DEFAULT 0,
        proportional_holiday_subsidy REAL DEFAULT 0,
        notice_period_days INTEGER DEFAULT 0,
        notice_compensation REAL DEFAULT 0,
        unused_leave_days INTEGER DEFAULT 0,
        unused_leave_compensation REAL DEFAULT 0,
        total_package REAL DEFAULT 0,
        processed_by TEXT,
        processed_at TEXT,
        letter_generated INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS salary_adjustments (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        employee_name TEXT,
        type TEXT,
        effective_date TEXT,
        previous_salary REAL DEFAULT 0,
        new_salary REAL DEFAULT 0,
        change_amount REAL DEFAULT 0,
        change_percent REAL DEFAULT 0,
        reason TEXT,
        previous_position TEXT,
        new_position TEXT,
        status TEXT DEFAULT 'pending',
        requested_by TEXT,
        requested_at TEXT,
        approved_by TEXT,
        approved_at TEXT,
        rejected_by TEXT,
        rejected_at TEXT,
        rejection_reason TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS loans (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        type TEXT,
        amount REAL DEFAULT 0,
        remaining_amount REAL DEFAULT 0,
        monthly_deduction REAL DEFAULT 0,
        installments INTEGER DEFAULT 1,
        paid_installments INTEGER DEFAULT 0,
        reason TEXT,
        approved_by TEXT,
        approved_at TEXT,
        status TEXT DEFAULT 'active',
        start_date TEXT,
        end_date TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS loan_payments (
        id TEXT PRIMARY KEY,
        loan_id TEXT NOT NULL,
        amount REAL DEFAULT 0,
        payroll_period_id TEXT,
        paid_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS attendance (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        date TEXT NOT NULL,
        clock_in TEXT,
        clock_out TEXT,
        status TEXT DEFAULT 'absent',
        scheduled_start TEXT DEFAULT '08:00',
        scheduled_end TEXT DEFAULT '17:00',
        break_duration_minutes INTEGER DEFAULT 60,
        late_minutes INTEGER DEFAULT 0,
        early_leave_minutes INTEGER DEFAULT 0,
        worked_minutes INTEGER DEFAULT 0,
        overtime_minutes INTEGER DEFAULT 0,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT,
        action TEXT,
        user_id TEXT,
        user_name TEXT,
        entity_type TEXT,
        entity_id TEXT,
        period_id TEXT,
        employee_id TEXT,
        previous_value TEXT,
        new_value TEXT,
        description TEXT,
        correction_reason TEXT,
        correction_reference TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      INSERT INTO users (id, username, password, name, role, is_active) 
      VALUES ('admin-001', 'admin', 'admin', 'Administrador', 'admin', 1);
    `);

    newDb.close();
    console.log('New database created at:', targetPath);
    
    return { success: true, path: targetPath };
  } catch (error) {
    console.error('Error creating database:', error);
    return { success: false, error: error.message };
  }
}

// Public function to create database (validates IP file first)
function createNewDatabase() {
  try {
    const ipConfig = parseIPFile();
    
    if (!ipConfig.valid || !ipConfig.path) {
      return { success: false, error: 'Configure o ficheiro IP com o caminho da base de dados primeiro.' };
    }
    
    if (!ipConfig.isServer) {
      return { success: false, error: 'Clientes não podem criar base de dados. Crie no servidor primeiro.' };
    }
    
    const targetPath = ipConfig.path;

    if (fs.existsSync(targetPath)) {
      return { success: false, error: 'A base de dados já existe neste caminho.' };
    }

    return createNewDatabaseInternal(targetPath);
  } catch (error) {
    console.error('Error creating database:', error);
    return { success: false, error: error.message };
  }
}

function runMigrations() {
  if (!db) return;
  
  try {
    // Ensure core tables exist
    db.exec(`
      CREATE TABLE IF NOT EXISTS employees (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS branches (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS deductions (id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS payroll_periods (id TEXT PRIMARY KEY, year INTEGER NOT NULL, month INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS payroll_entries (id TEXT PRIMARY KEY, period_id TEXT NOT NULL, employee_id TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS holidays (id TEXT PRIMARY KEY, employee_id TEXT NOT NULL, year INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS absences (id TEXT PRIMARY KEY, employee_id TEXT NOT NULL, type TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    `);

    // Ensure default admin
    try {
      db.exec("INSERT OR IGNORE INTO users (id, username, password, name, role, is_active) VALUES ('admin-001', 'admin', 'admin', 'Administrador', 'admin', 1)");
    } catch (e) {}

    const addColumnIfMissing = (table, column, sql) => {
      try {
        const info = db.prepare(`PRAGMA table_info(${table})`).all();
        const columns = info.map(col => col.name);
        if (!columns.includes(column)) {
          db.exec(sql);
          console.log(`Migration: Added ${column} to ${table}`);
        }
      } catch (err) {}
    };
    
    // Employee columns
    addColumnIfMissing('employees', 'employee_number', "ALTER TABLE employees ADD COLUMN employee_number TEXT");
    addColumnIfMissing('employees', 'position', "ALTER TABLE employees ADD COLUMN position TEXT");
    addColumnIfMissing('employees', 'department', "ALTER TABLE employees ADD COLUMN department TEXT");
    addColumnIfMissing('employees', 'category', "ALTER TABLE employees ADD COLUMN category TEXT DEFAULT 'other'");
    addColumnIfMissing('employees', 'branch_id', "ALTER TABLE employees ADD COLUMN branch_id TEXT");
    addColumnIfMissing('employees', 'hire_date', "ALTER TABLE employees ADD COLUMN hire_date TEXT");
    addColumnIfMissing('employees', 'birth_date', "ALTER TABLE employees ADD COLUMN birth_date TEXT");
    addColumnIfMissing('employees', 'contract_type', "ALTER TABLE employees ADD COLUMN contract_type TEXT DEFAULT 'permanent'");
    addColumnIfMissing('employees', 'contract_end_date', "ALTER TABLE employees ADD COLUMN contract_end_date TEXT");
    addColumnIfMissing('employees', 'base_salary', "ALTER TABLE employees ADD COLUMN base_salary REAL DEFAULT 0");
    addColumnIfMissing('employees', 'payment_method', "ALTER TABLE employees ADD COLUMN payment_method TEXT DEFAULT 'bank_transfer'");
    addColumnIfMissing('employees', 'bank_name', "ALTER TABLE employees ADD COLUMN bank_name TEXT");
    addColumnIfMissing('employees', 'bank_account', "ALTER TABLE employees ADD COLUMN bank_account TEXT");
    addColumnIfMissing('employees', 'iban', "ALTER TABLE employees ADD COLUMN iban TEXT");
    addColumnIfMissing('employees', 'nif', "ALTER TABLE employees ADD COLUMN nif TEXT");
    addColumnIfMissing('employees', 'social_security', "ALTER TABLE employees ADD COLUMN social_security TEXT");
    addColumnIfMissing('employees', 'bi', "ALTER TABLE employees ADD COLUMN bi TEXT");
    addColumnIfMissing('employees', 'address', "ALTER TABLE employees ADD COLUMN address TEXT");
    addColumnIfMissing('employees', 'phone', "ALTER TABLE employees ADD COLUMN phone TEXT");
    addColumnIfMissing('employees', 'email', "ALTER TABLE employees ADD COLUMN email TEXT");
    addColumnIfMissing('employees', 'emergency_contact', "ALTER TABLE employees ADD COLUMN emergency_contact TEXT");
    addColumnIfMissing('employees', 'emergency_phone', "ALTER TABLE employees ADD COLUMN emergency_phone TEXT");
    addColumnIfMissing('employees', 'nationality', "ALTER TABLE employees ADD COLUMN nationality TEXT");
    addColumnIfMissing('employees', 'gender', "ALTER TABLE employees ADD COLUMN gender TEXT");
    addColumnIfMissing('employees', 'marital_status', "ALTER TABLE employees ADD COLUMN marital_status TEXT");
    addColumnIfMissing('employees', 'photo', "ALTER TABLE employees ADD COLUMN photo TEXT");
    addColumnIfMissing('employees', 'status', "ALTER TABLE employees ADD COLUMN status TEXT DEFAULT 'active'");
    addColumnIfMissing('employees', 'notes', "ALTER TABLE employees ADD COLUMN notes TEXT");
    addColumnIfMissing('employees', 'family_allowance', "ALTER TABLE employees ADD COLUMN family_allowance REAL DEFAULT 0");
    addColumnIfMissing('employees', 'monthly_bonus', "ALTER TABLE employees ADD COLUMN monthly_bonus REAL DEFAULT 0");
    addColumnIfMissing('employees', 'holiday_subsidy', "ALTER TABLE employees ADD COLUMN holiday_subsidy REAL DEFAULT 0");
    addColumnIfMissing('employees', 'meal_allowance', "ALTER TABLE employees ADD COLUMN meal_allowance REAL DEFAULT 0");
    addColumnIfMissing('employees', 'transport_allowance', "ALTER TABLE employees ADD COLUMN transport_allowance REAL DEFAULT 0");
    addColumnIfMissing('employees', 'other_allowances', "ALTER TABLE employees ADD COLUMN other_allowances REAL DEFAULT 0");
    addColumnIfMissing('employees', 'is_retired', "ALTER TABLE employees ADD COLUMN is_retired INTEGER DEFAULT 0");
    addColumnIfMissing('employees', 'exit_date', "ALTER TABLE employees ADD COLUMN exit_date TEXT");
    addColumnIfMissing('employees', 'exit_reason', "ALTER TABLE employees ADD COLUMN exit_reason TEXT");
    addColumnIfMissing('employees', 'exit_note', "ALTER TABLE employees ADD COLUMN exit_note TEXT");
    addColumnIfMissing('employees', 'exit_processed_by', "ALTER TABLE employees ADD COLUMN exit_processed_by TEXT");
    addColumnIfMissing('employees', 'exit_processed_at', "ALTER TABLE employees ADD COLUMN exit_processed_at TEXT");
    addColumnIfMissing('employees', 'base_pay_only', "ALTER TABLE employees ADD COLUMN base_pay_only INTEGER DEFAULT 0");
    addColumnIfMissing('employees', 'base_pay_only_since', "ALTER TABLE employees ADD COLUMN base_pay_only_since TEXT");
    addColumnIfMissing('employees', 'base_pay_only_note', "ALTER TABLE employees ADD COLUMN base_pay_only_note TEXT");
    addColumnIfMissing('employees', 'paused_benefits', "ALTER TABLE employees ADD COLUMN paused_benefits TEXT");

    addColumnIfMissing('terminations', 'is_light_exit', "ALTER TABLE terminations ADD COLUMN is_light_exit INTEGER DEFAULT 0");
    addColumnIfMissing('terminations', 'status', "ALTER TABLE terminations ADD COLUMN status TEXT DEFAULT 'completed'");
    addColumnIfMissing('terminations', 'requested_by', "ALTER TABLE terminations ADD COLUMN requested_by TEXT");
    addColumnIfMissing('terminations', 'requested_by_id', "ALTER TABLE terminations ADD COLUMN requested_by_id TEXT");
    addColumnIfMissing('terminations', 'requested_at', "ALTER TABLE terminations ADD COLUMN requested_at TEXT");
    addColumnIfMissing('terminations', 'confirmed_by', "ALTER TABLE terminations ADD COLUMN confirmed_by TEXT");
    addColumnIfMissing('terminations', 'confirmed_by_id', "ALTER TABLE terminations ADD COLUMN confirmed_by_id TEXT");
    addColumnIfMissing('terminations', 'confirmed_at', "ALTER TABLE terminations ADD COLUMN confirmed_at TEXT");
    addColumnIfMissing('terminations', 'gross_package', "ALTER TABLE terminations ADD COLUMN gross_package REAL DEFAULT 0");
    addColumnIfMissing('terminations', 'debt_deducted', "ALTER TABLE terminations ADD COLUMN debt_deducted REAL DEFAULT 0");
    addColumnIfMissing('terminations', 'net_package', "ALTER TABLE terminations ADD COLUMN net_package REAL DEFAULT 0");
    addColumnIfMissing('terminations', 'written_agreement', "ALTER TABLE terminations ADD COLUMN written_agreement INTEGER DEFAULT 0");
    addColumnIfMissing('terminations', 'agreement_note', "ALTER TABLE terminations ADD COLUMN agreement_note TEXT");
    addColumnIfMissing('terminations', 'settlement_json', "ALTER TABLE terminations ADD COLUMN settlement_json TEXT");
    
    // Branch columns
    addColumnIfMissing('branches', 'code', "ALTER TABLE branches ADD COLUMN code TEXT");
    addColumnIfMissing('branches', 'province', "ALTER TABLE branches ADD COLUMN province TEXT");
    addColumnIfMissing('branches', 'city', "ALTER TABLE branches ADD COLUMN city TEXT");
    addColumnIfMissing('branches', 'address', "ALTER TABLE branches ADD COLUMN address TEXT");
    addColumnIfMissing('branches', 'phone', "ALTER TABLE branches ADD COLUMN phone TEXT");
    addColumnIfMissing('branches', 'email', "ALTER TABLE branches ADD COLUMN email TEXT");
    addColumnIfMissing('branches', 'manager_id', "ALTER TABLE branches ADD COLUMN manager_id TEXT");
    addColumnIfMissing('branches', 'is_headquarters', "ALTER TABLE branches ADD COLUMN is_headquarters INTEGER DEFAULT 0");
    addColumnIfMissing('branches', 'is_active', "ALTER TABLE branches ADD COLUMN is_active INTEGER DEFAULT 1");
    addColumnIfMissing('branches', 'pin', "ALTER TABLE branches ADD COLUMN pin TEXT");
    
    // Deduction columns
    addColumnIfMissing('deductions', 'employee_id', "ALTER TABLE deductions ADD COLUMN employee_id TEXT");
    addColumnIfMissing('deductions', 'description', "ALTER TABLE deductions ADD COLUMN description TEXT");
    addColumnIfMissing('deductions', 'total_amount', "ALTER TABLE deductions ADD COLUMN total_amount REAL");
    addColumnIfMissing('deductions', 'amount', "ALTER TABLE deductions ADD COLUMN amount REAL DEFAULT 0");
    addColumnIfMissing('deductions', 'date', "ALTER TABLE deductions ADD COLUMN date TEXT");
    addColumnIfMissing('deductions', 'payroll_period_id', "ALTER TABLE deductions ADD COLUMN payroll_period_id TEXT");
    addColumnIfMissing('deductions', 'is_applied', "ALTER TABLE deductions ADD COLUMN is_applied INTEGER DEFAULT 0");
    addColumnIfMissing('deductions', 'installments', "ALTER TABLE deductions ADD COLUMN installments INTEGER");
    addColumnIfMissing('deductions', 'current_installment', "ALTER TABLE deductions ADD COLUMN current_installment INTEGER");
    addColumnIfMissing('deductions', 'installments_paid', "ALTER TABLE deductions ADD COLUMN installments_paid INTEGER DEFAULT 0");
    addColumnIfMissing('deductions', 'remaining_amount', "ALTER TABLE deductions ADD COLUMN remaining_amount REAL");
    addColumnIfMissing('deductions', 'is_fully_paid', "ALTER TABLE deductions ADD COLUMN is_fully_paid INTEGER DEFAULT 0");
    addColumnIfMissing('deductions', 'ignore_warehouse_cap', "ALTER TABLE deductions ADD COLUMN ignore_warehouse_cap INTEGER DEFAULT 0");
    addColumnIfMissing('deductions', 'deduct_from_period_id', "ALTER TABLE deductions ADD COLUMN deduct_from_period_id TEXT");
    addColumnIfMissing('deductions', 'scheduling_mode', "ALTER TABLE deductions ADD COLUMN scheduling_mode TEXT DEFAULT 'sequential'");
    addColumnIfMissing('deductions', 'created_by', "ALTER TABLE deductions ADD COLUMN created_by TEXT");
    addColumnIfMissing('deductions', 'created_by_name', "ALTER TABLE deductions ADD COLUMN created_by_name TEXT");

    // Backfill who registered from audit logs (safe no-op when already set)
    try {
      db.exec(`
        UPDATE deductions
        SET
          created_by = (
            SELECT al.user_id FROM audit_logs al
            WHERE al.entity_id = deductions.id
              AND al.action = 'deduction_created'
            ORDER BY al.timestamp ASC
            LIMIT 1
          ),
          created_by_name = (
            SELECT al.user_name FROM audit_logs al
            WHERE al.entity_id = deductions.id
              AND al.action = 'deduction_created'
            ORDER BY al.timestamp ASC
            LIMIT 1
          )
        WHERE (created_by IS NULL OR created_by = '' OR created_by_name IS NULL OR created_by_name = '')
          AND EXISTS (
            SELECT 1 FROM audit_logs al
            WHERE al.entity_id = deductions.id AND al.action = 'deduction_created'
          );
      `);
    } catch (err) {
      console.warn('Migration: deduction created_by backfill skipped', err?.message || err);
    }

    // Backfill new installment-tracking columns for existing DBs (safe no-op if already populated)
    try {
      db.exec(`
        UPDATE deductions
        SET total_amount = COALESCE(total_amount, amount)
        WHERE total_amount IS NULL;

        UPDATE deductions
        SET installments = COALESCE(installments, 1)
        WHERE installments IS NULL;

        UPDATE deductions
        SET installments_paid = COALESCE(installments_paid, COALESCE(current_installment, 0))
        WHERE installments_paid IS NULL;

        UPDATE deductions
        SET remaining_amount = COALESCE(
          remaining_amount,
          MAX(
            0,
            total_amount - (installments_paid * (total_amount / COALESCE(NULLIF(installments, 0), 1)))
          )
        )
        WHERE remaining_amount IS NULL;

        UPDATE deductions
        SET is_fully_paid = COALESCE(
          is_fully_paid,
          CASE
            WHEN installments_paid >= COALESCE(NULLIF(installments, 0), 1) OR remaining_amount <= 0 THEN 1
            ELSE 0
          END
        )
        WHERE is_fully_paid IS NULL;
      `);
      console.log('Migration: Backfilled deductions installment-tracking columns');
    } catch (e) {
      console.error('Migration: Failed to backfill deductions installment columns:', e?.message || e);
    }
    
    // User columns
    addColumnIfMissing('users', 'name', "ALTER TABLE users ADD COLUMN name TEXT");
    addColumnIfMissing('users', 'role', "ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'viewer'");
    addColumnIfMissing('users', 'is_active', "ALTER TABLE users ADD COLUMN is_active INTEGER DEFAULT 1");
    addColumnIfMissing('users', 'custom_permissions', "ALTER TABLE users ADD COLUMN custom_permissions TEXT");
    addColumnIfMissing('users', 'branch_id', "ALTER TABLE users ADD COLUMN branch_id TEXT");
    
    // Absence columns
    addColumnIfMissing('absences', 'status', "ALTER TABLE absences ADD COLUMN status TEXT DEFAULT 'pending'");
    addColumnIfMissing('absences', 'days', "ALTER TABLE absences ADD COLUMN days INTEGER DEFAULT 1");
    addColumnIfMissing('absences', 'reason', "ALTER TABLE absences ADD COLUMN reason TEXT");
    addColumnIfMissing('absences', 'document_path', "ALTER TABLE absences ADD COLUMN document_path TEXT");
    addColumnIfMissing('absences', 'justified_at', "ALTER TABLE absences ADD COLUMN justified_at TEXT");
    addColumnIfMissing('absences', 'justification_document', "ALTER TABLE absences ADD COLUMN justification_document TEXT");
    addColumnIfMissing('absences', 'justification_notes', "ALTER TABLE absences ADD COLUMN justification_notes TEXT");
    addColumnIfMissing('absences', 'approved_by', "ALTER TABLE absences ADD COLUMN approved_by TEXT");
    addColumnIfMissing('absences', 'approved_at', "ALTER TABLE absences ADD COLUMN approved_at TEXT");
    addColumnIfMissing('absences', 'rejection_reason', "ALTER TABLE absences ADD COLUMN rejection_reason TEXT");
    
    // Holiday columns
    addColumnIfMissing('holidays', 'days_used', "ALTER TABLE holidays ADD COLUMN days_used INTEGER DEFAULT 0");
    addColumnIfMissing('holidays', 'start_date', "ALTER TABLE holidays ADD COLUMN start_date TEXT");
    addColumnIfMissing('holidays', 'end_date', "ALTER TABLE holidays ADD COLUMN end_date TEXT");
    addColumnIfMissing('holidays', 'subsidy_paid', "ALTER TABLE holidays ADD COLUMN subsidy_paid INTEGER DEFAULT 0");
    addColumnIfMissing('holidays', 'subsidy_paid_month', "ALTER TABLE holidays ADD COLUMN subsidy_paid_month INTEGER");
    addColumnIfMissing('holidays', 'subsidy_paid_year', "ALTER TABLE holidays ADD COLUMN subsidy_paid_year INTEGER");
    addColumnIfMissing('holidays', 'notes', "ALTER TABLE holidays ADD COLUMN notes TEXT");
    addColumnIfMissing('holidays', 'days_bought', "ALTER TABLE holidays ADD COLUMN days_bought INTEGER DEFAULT 0");
    addColumnIfMissing('holidays', 'buyout_total_amount', "ALTER TABLE holidays ADD COLUMN buyout_total_amount REAL DEFAULT 0");
    addColumnIfMissing('holidays', 'buyout_entries', "ALTER TABLE holidays ADD COLUMN buyout_entries TEXT");
    addColumnIfMissing('holidays', 'days_taken_outside', "ALTER TABLE holidays ADD COLUMN days_taken_outside INTEGER DEFAULT 0");
    
    // Payroll period columns
    addColumnIfMissing('payroll_periods', 'type', "ALTER TABLE payroll_periods ADD COLUMN type TEXT DEFAULT 'monthly'");
    addColumnIfMissing('payroll_periods', 'start_date', "ALTER TABLE payroll_periods ADD COLUMN start_date TEXT");
    addColumnIfMissing('payroll_periods', 'end_date', "ALTER TABLE payroll_periods ADD COLUMN end_date TEXT");
    addColumnIfMissing('payroll_periods', 'status', "ALTER TABLE payroll_periods ADD COLUMN status TEXT DEFAULT 'draft'");
    addColumnIfMissing('payroll_periods', 'total_gross', "ALTER TABLE payroll_periods ADD COLUMN total_gross REAL DEFAULT 0");
    addColumnIfMissing('payroll_periods', 'total_net', "ALTER TABLE payroll_periods ADD COLUMN total_net REAL DEFAULT 0");
    addColumnIfMissing('payroll_periods', 'total_deductions', "ALTER TABLE payroll_periods ADD COLUMN total_deductions REAL DEFAULT 0");
    addColumnIfMissing('payroll_periods', 'total_employer_costs', "ALTER TABLE payroll_periods ADD COLUMN total_employer_costs REAL DEFAULT 0");
    addColumnIfMissing('payroll_periods', 'processed_at', "ALTER TABLE payroll_periods ADD COLUMN processed_at TEXT");
    addColumnIfMissing('payroll_periods', 'approved_at', "ALTER TABLE payroll_periods ADD COLUMN approved_at TEXT");
    addColumnIfMissing('payroll_periods', 'paid_at', "ALTER TABLE payroll_periods ADD COLUMN paid_at TEXT");
    addColumnIfMissing('payroll_periods', 'notes', "ALTER TABLE payroll_periods ADD COLUMN notes TEXT");
    addColumnIfMissing('payroll_periods', 'cutoff_date', "ALTER TABLE payroll_periods ADD COLUMN cutoff_date TEXT");
    
    // Payroll entry columns
    addColumnIfMissing('payroll_entries', 'employee_name', "ALTER TABLE payroll_entries ADD COLUMN employee_name TEXT");
    addColumnIfMissing('payroll_entries', 'employee_position', "ALTER TABLE payroll_entries ADD COLUMN employee_position TEXT");
    addColumnIfMissing('payroll_entries', 'employee_department', "ALTER TABLE payroll_entries ADD COLUMN employee_department TEXT");
    addColumnIfMissing('payroll_entries', 'branch_id', "ALTER TABLE payroll_entries ADD COLUMN branch_id TEXT");
    addColumnIfMissing('payroll_entries', 'contract_type', "ALTER TABLE payroll_entries ADD COLUMN contract_type TEXT");

    addColumnIfMissing('payroll_entries', 'base_salary', "ALTER TABLE payroll_entries ADD COLUMN base_salary REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'gross_salary', "ALTER TABLE payroll_entries ADD COLUMN gross_salary REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'net_salary', "ALTER TABLE payroll_entries ADD COLUMN net_salary REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'irt', "ALTER TABLE payroll_entries ADD COLUMN irt REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'inss_employee', "ALTER TABLE payroll_entries ADD COLUMN inss_employee REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'inss_employer', "ALTER TABLE payroll_entries ADD COLUMN inss_employer REAL DEFAULT 0");

    addColumnIfMissing('payroll_entries', 'total_deductions', "ALTER TABLE payroll_entries ADD COLUMN total_deductions REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'total_bonuses', "ALTER TABLE payroll_entries ADD COLUMN total_bonuses REAL DEFAULT 0");

    addColumnIfMissing('payroll_entries', 'subsidy_alimentacao', "ALTER TABLE payroll_entries ADD COLUMN subsidy_alimentacao REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'subsidy_transporte', "ALTER TABLE payroll_entries ADD COLUMN subsidy_transporte REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'other_allowances', "ALTER TABLE payroll_entries ADD COLUMN other_allowances REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'subsidy_ferias', "ALTER TABLE payroll_entries ADD COLUMN subsidy_ferias REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'subsidy_natal', "ALTER TABLE payroll_entries ADD COLUMN subsidy_natal REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'family_allowance', "ALTER TABLE payroll_entries ADD COLUMN family_allowance REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'monthly_bonus', "ALTER TABLE payroll_entries ADD COLUMN monthly_bonus REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'one_off_extra', "ALTER TABLE payroll_entries ADD COLUMN one_off_extra REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'one_off_extra_note', "ALTER TABLE payroll_entries ADD COLUMN one_off_extra_note TEXT");
    addColumnIfMissing('payroll_entries', 'one_off_debt_discount', "ALTER TABLE payroll_entries ADD COLUMN one_off_debt_discount REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'holiday_buyout_amount', "ALTER TABLE payroll_entries ADD COLUMN holiday_buyout_amount REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'holiday_buyout_note', "ALTER TABLE payroll_entries ADD COLUMN holiday_buyout_note TEXT");

    // Overtime (legacy totals + detailed breakdown used by the app)
    addColumnIfMissing('payroll_entries', 'overtime_hours', "ALTER TABLE payroll_entries ADD COLUMN overtime_hours REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'overtime_hours_normal', "ALTER TABLE payroll_entries ADD COLUMN overtime_hours_normal REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'overtime_hours_night', "ALTER TABLE payroll_entries ADD COLUMN overtime_hours_night REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'overtime_hours_holiday', "ALTER TABLE payroll_entries ADD COLUMN overtime_hours_holiday REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'overtime_normal', "ALTER TABLE payroll_entries ADD COLUMN overtime_normal REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'overtime_night', "ALTER TABLE payroll_entries ADD COLUMN overtime_night REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'overtime_holiday', "ALTER TABLE payroll_entries ADD COLUMN overtime_holiday REAL DEFAULT 0");

    addColumnIfMissing('payroll_entries', 'absence_days', "ALTER TABLE payroll_entries ADD COLUMN absence_days INTEGER DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'absence_deduction', "ALTER TABLE payroll_entries ADD COLUMN absence_deduction REAL DEFAULT 0");

    // Deductions breakdown used by the app
    addColumnIfMissing('payroll_entries', 'loan_deduction', "ALTER TABLE payroll_entries ADD COLUMN loan_deduction REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'advance_deduction', "ALTER TABLE payroll_entries ADD COLUMN advance_deduction REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'other_deductions_amount', "ALTER TABLE payroll_entries ADD COLUMN other_deductions_amount REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'deduction_details', "ALTER TABLE payroll_entries ADD COLUMN deduction_details TEXT");
    addColumnIfMissing('payroll_entries', 'paid_early', "ALTER TABLE payroll_entries ADD COLUMN paid_early INTEGER DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'paid_early_at', "ALTER TABLE payroll_entries ADD COLUMN paid_early_at TEXT");
    addColumnIfMissing('payroll_entries', 'paid_early_amount', "ALTER TABLE payroll_entries ADD COLUMN paid_early_amount REAL");
    addColumnIfMissing('payroll_entries', 'paid_early_reason', "ALTER TABLE payroll_entries ADD COLUMN paid_early_reason TEXT");
    addColumnIfMissing('payroll_entries', 'paid_early_authorized_by', "ALTER TABLE payroll_entries ADD COLUMN paid_early_authorized_by TEXT");
    addColumnIfMissing('payroll_entries', 'paid_early_payment_method', "ALTER TABLE payroll_entries ADD COLUMN paid_early_payment_method TEXT");

    addColumnIfMissing('payroll_entries', 'total_employer_cost', "ALTER TABLE payroll_entries ADD COLUMN total_employer_cost REAL DEFAULT 0");
    addColumnIfMissing('payroll_entries', 'status', "ALTER TABLE payroll_entries ADD COLUMN status TEXT DEFAULT 'draft'");

    // Legacy/free-form fields (kept for backwards compatibility)
    addColumnIfMissing('payroll_entries', 'other_deductions', "ALTER TABLE payroll_entries ADD COLUMN other_deductions TEXT");
    addColumnIfMissing('payroll_entries', 'other_bonuses', "ALTER TABLE payroll_entries ADD COLUMN other_bonuses TEXT");
    addColumnIfMissing('payroll_entries', 'notes', "ALTER TABLE payroll_entries ADD COLUMN notes TEXT");
    addColumnIfMissing('payroll_entries', 'leave_notes', "ALTER TABLE payroll_entries ADD COLUMN leave_notes TEXT");
    
    // Document columns
    addColumnIfMissing('documents', 'employee_id', "ALTER TABLE documents ADD COLUMN employee_id TEXT");
    addColumnIfMissing('documents', 'type', "ALTER TABLE documents ADD COLUMN type TEXT");
    addColumnIfMissing('documents', 'file_path', "ALTER TABLE documents ADD COLUMN file_path TEXT");
    
    // Create bulk_attendance table for absence days and delay hours per employee per month
    // Uses FULL salary (base + all bonuses) for deduction calculation:
    // Daily Rate = Full Salary / 30, Hourly Rate = Daily Rate / 8
    db.exec(`
      CREATE TABLE IF NOT EXISTS bulk_attendance (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        month INTEGER NOT NULL,
        year INTEGER NOT NULL,
        absence_days REAL DEFAULT 0,
        delay_hours REAL DEFAULT 0,
        daily_rate REAL DEFAULT 0,
        hourly_rate REAL DEFAULT 0,
        absence_deduction REAL DEFAULT 0,
        delay_deduction REAL DEFAULT 0,
        total_deduction REAL DEFAULT 0,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(employee_id, month, year)
      );
    `);
    console.log('Migration: Ensured bulk_attendance table exists');
    
    // Add justified_absence_days column to bulk_attendance
    addColumnIfMissing('bulk_attendance', 'justified_absence_days', "ALTER TABLE bulk_attendance ADD COLUMN justified_absence_days REAL DEFAULT 0");
    
    // Daily attendance marking table (for shop/branch daily marking)
    db.exec(`
      CREATE TABLE IF NOT EXISTS daily_attendance (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'present',
        delay_hours REAL DEFAULT 0,
        notes TEXT,
        marked_by TEXT,
        branch_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(employee_id, date)
      );
    `);
    console.log('Migration: Ensured daily_attendance table exists');
    
    // Overtime payments table for daily overtime payment records
    db.exec(`
      CREATE TABLE IF NOT EXISTS overtime_payments (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        branch_id TEXT,
        branch_name TEXT,
        entries TEXT,
        total_amount REAL DEFAULT 0,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured overtime_payments table exists');

    // Daily overtime register for payroll (folha) — separate from overtime_payments cash receipts
    db.exec(`
      CREATE TABLE IF NOT EXISTS overtime_registers (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        date TEXT NOT NULL,
        hours_normal REAL DEFAULT 0,
        hours_night REAL DEFAULT 0,
        hours_holiday REAL DEFAULT 0,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(employee_id, date)
      );
    `);
    console.log('Migration: Ensured overtime_registers table exists');

    // Salary advance REQUESTS (pedido → admin approve → creates deduction)
    db.exec(`
      CREATE TABLE IF NOT EXISTS advance_requests (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        employee_name TEXT,
        employee_number TEXT,
        branch_id TEXT,
        branch_name TEXT,
        position TEXT,
        hire_date TEXT,
        base_salary REAL DEFAULT 0,
        meal_allowance REAL DEFAULT 0,
        transport_allowance REAL DEFAULT 0,
        amount_owed REAL DEFAULT 0,
        requested_amount REAL DEFAULT 0,
        reason TEXT,
        installments INTEGER DEFAULT 1,
        monthly_amount REAL DEFAULT 0,
        deduct_from_period_id TEXT,
        status TEXT DEFAULT 'pending',
        requested_by_user_id TEXT,
        requested_by_name TEXT,
        reviewed_by_user_id TEXT,
        reviewed_by_name TEXT,
        reviewed_at TEXT,
        rejection_reason TEXT,
        deduction_id TEXT,
        request_date TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured advance_requests table exists');


    // === HR TABLES (disciplinary, terminations, salary adjustments, loans, attendance, audit) ===
    db.exec(`
      CREATE TABLE IF NOT EXISTS disciplinary_records (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT DEFAULT 'pendente',
        date TEXT,
        description TEXT,
        duration INTEGER,
        created_by TEXT,
        resolution TEXT,
        resolution_date TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured disciplinary_records table exists');

    db.exec(`
      CREATE TABLE IF NOT EXISTS terminations (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        employee_name TEXT,
        termination_date TEXT,
        reason TEXT,
        reason_details TEXT,
        years_of_service REAL DEFAULT 0,
        final_base_salary REAL DEFAULT 0,
        severance_pay REAL DEFAULT 0,
        proportional_leave REAL DEFAULT 0,
        proportional_13th REAL DEFAULT 0,
        proportional_holiday_subsidy REAL DEFAULT 0,
        notice_period_days INTEGER DEFAULT 0,
        notice_compensation REAL DEFAULT 0,
        unused_leave_days INTEGER DEFAULT 0,
        unused_leave_compensation REAL DEFAULT 0,
        total_package REAL DEFAULT 0,
        processed_by TEXT,
        processed_at TEXT,
        letter_generated INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured terminations table exists');

    db.exec(`
      CREATE TABLE IF NOT EXISTS salary_adjustments (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        employee_name TEXT,
        type TEXT,
        effective_date TEXT,
        previous_salary REAL DEFAULT 0,
        new_salary REAL DEFAULT 0,
        change_amount REAL DEFAULT 0,
        change_percent REAL DEFAULT 0,
        reason TEXT,
        previous_position TEXT,
        new_position TEXT,
        status TEXT DEFAULT 'pending',
        requested_by TEXT,
        requested_at TEXT,
        approved_by TEXT,
        approved_at TEXT,
        rejected_by TEXT,
        rejected_at TEXT,
        rejection_reason TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured salary_adjustments table exists');
    addColumnIfMissing('salary_adjustments', 'applied_at', "ALTER TABLE salary_adjustments ADD COLUMN applied_at TEXT");

    db.exec(`
      CREATE TABLE IF NOT EXISTS branch_transfers (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        employee_name TEXT,
        from_branch_id TEXT,
        from_branch_name TEXT,
        to_branch_id TEXT NOT NULL,
        to_branch_name TEXT,
        effective_date TEXT,
        reason TEXT,
        transferred_by TEXT,
        transferred_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured branch_transfers table exists');

    db.exec(`
      CREATE TABLE IF NOT EXISTS loans (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        type TEXT,
        amount REAL DEFAULT 0,
        remaining_amount REAL DEFAULT 0,
        monthly_deduction REAL DEFAULT 0,
        installments INTEGER DEFAULT 1,
        paid_installments INTEGER DEFAULT 0,
        reason TEXT,
        approved_by TEXT,
        approved_at TEXT,
        status TEXT DEFAULT 'active',
        start_date TEXT,
        end_date TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured loans table exists');

    db.exec(`
      CREATE TABLE IF NOT EXISTS loan_payments (
        id TEXT PRIMARY KEY,
        loan_id TEXT NOT NULL,
        amount REAL DEFAULT 0,
        payroll_period_id TEXT,
        paid_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured loan_payments table exists');

    db.exec(`
      CREATE TABLE IF NOT EXISTS attendance (
        id TEXT PRIMARY KEY,
        employee_id TEXT NOT NULL,
        date TEXT NOT NULL,
        clock_in TEXT,
        clock_out TEXT,
        status TEXT DEFAULT 'absent',
        scheduled_start TEXT DEFAULT '08:00',
        scheduled_end TEXT DEFAULT '17:00',
        break_duration_minutes INTEGER DEFAULT 60,
        late_minutes INTEGER DEFAULT 0,
        early_leave_minutes INTEGER DEFAULT 0,
        worked_minutes INTEGER DEFAULT 0,
        overtime_minutes INTEGER DEFAULT 0,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured attendance table exists');

    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT,
        action TEXT,
        user_id TEXT,
        user_name TEXT,
        entity_type TEXT,
        entity_id TEXT,
        period_id TEXT,
        employee_id TEXT,
        previous_value TEXT,
        new_value TEXT,
        description TEXT,
        correction_reason TEXT,
        correction_reference TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('Migration: Ensured audit_logs table exists');

    console.log('Database migrations completed');
  } catch (error) {
    console.error('Error running migrations:', error);
  }
}

// ============= UTILITY FUNCTIONS =============
function getLocalIPAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push(iface.address);
      }
    }
  }
  
  return addresses;
}

function readIPFile() {
  try {
    if (!fs.existsSync(IP_FILE_PATH)) {
      return { exists: false, content: '', path: IP_FILE_PATH };
    }
    const content = fs.readFileSync(IP_FILE_PATH, 'utf-8').trim();
    return { exists: true, content, path: IP_FILE_PATH };
  } catch (error) {
    return { exists: false, content: '', error: error.message, path: IP_FILE_PATH };
  }
}

function writeIPFile(content) {
  try {
    const normalized = normalizeIpFileContent(content);
    fs.writeFileSync(IP_FILE_PATH, normalized, 'utf-8');
    return { success: true, path: IP_FILE_PATH };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

function getDistPath() {
  if (app.isPackaged) {
    const possiblePaths = [
      path.join(app.getAppPath(), 'dist', 'index.html'),
      path.join(path.dirname(app.getPath('exe')), 'resources', 'app', 'dist', 'index.html'),
      path.join(__dirname, '..', 'dist', 'index.html'),
    ];
    
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) return p;
    }
    
    return path.join(app.getAppPath(), 'dist', 'index.html');
  }
  
  return path.join(__dirname, '..', 'dist', 'index.html');
}

// ============= HTTP SERVER (serves web app for phones/browsers) =============
function startHTTPServer() {
  if (httpServer) {
    console.log('[HTTP] Server already running');
    return;
  }

  // Find the dist directory
  const distPaths = [
    path.join(path.dirname(app.getPath('exe')), 'resources', 'app', 'dist'),
    path.join(app.getAppPath(), 'dist'),
    path.join(__dirname, '..', 'dist'),
  ];

  let distDir = null;
  for (const p of distPaths) {
    if (fs.existsSync(path.join(p, 'index.html'))) {
      distDir = p;
      break;
    }
  }

  if (!distDir) {
    console.log('[HTTP] No dist directory found, HTTP server not started');
    return;
  }

  const MIME_TYPES = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.webmanifest': 'application/manifest+json',
    '.webp': 'image/webp',
  };

  httpServer = http.createServer((req, res) => {
    // CORS headers so browser WebSocket and fetch work
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Inject server config for browser clients
    if (req.url === '/api/server-info') {
      const localIPs = getLocalIPs();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        wsPort: actualWsPort,
        computerName: os.hostname(),
        localIPs,
        isServer: true,
      }));
      return;
    }

    let urlPath = req.url.split('?')[0];
    if (urlPath === '/') urlPath = '/index.html';

    const filePath = path.join(distDir, urlPath);

    // Security: prevent directory traversal
    if (!filePath.startsWith(distDir)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    // Try to serve the file, fallback to index.html for SPA routing
    const tryServe = (fp) => {
      if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
        const ext = path.extname(fp).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        fs.createReadStream(fp).pipe(res);
        return true;
      }
      return false;
    };

    if (!tryServe(filePath)) {
      // SPA fallback: serve index.html for any unknown route
      tryServe(path.join(distDir, 'index.html'));
    }
  });

  httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
    const localIPs = getLocalIPs();
    console.log(`✅ HTTP server running on port ${HTTP_PORT}`);
    console.log(`📱 Phone access URLs:`);
    localIPs.forEach(ip => {
      console.log(`   http://${ip}:${HTTP_PORT}`);
    });
  });

  httpServer.on('error', (err) => {
    console.error('[HTTP] Server error:', err.message);
    httpServer = null;
  });
}

function getLocalIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name in interfaces) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

// ============= WINDOW =============
function getAppIconPath() {
  const candidates = process.platform === 'win32'
    ? [
        path.join(__dirname, '../public/app-icon-robot.ico'),
        path.join(__dirname, '../public/payrollao-icon.ico'),
      ]
    : [
        path.join(__dirname, '../public/pwa-512x512.png'),
        path.join(__dirname, '../public/icon-192.png'),
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function createWindow() {
  const iconPath = getAppIconPath();
  console.log('[Window] App icon:', iconPath);
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    autoHideMenuBar: true,
    title: 'PayrollAO - Sistema de Folha Salarial',
  });

  // Force taskbar/title icon after create (Windows often ignores constructor icon in dev)
  try {
    if (iconPath && fs.existsSync(iconPath)) {
      mainWindow.setIcon(iconPath);
    }
  } catch (err) {
    console.warn('[Window] setIcon failed:', err?.message || err);
  }

  const devUrl = process.env.PAYROLLAO_DEV_URL || 'http://localhost:8080';
  const useDevServer = shouldUseDevServer();

  if (useDevServer) {
    mainWindow.loadURL(devUrl);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
    mainWindow.webContents.on('did-fail-load', () => {
      const indexPath = getDistPath();
      if (fs.existsSync(indexPath)) {
        console.log('[Dev] Vite not ready — loading built dist:', indexPath);
        mainWindow.loadFile(indexPath);
      }
    });
  } else {
    const indexPath = getDistPath();
    mainWindow.loadFile(indexPath);
  }

  mainWindow.on('close', (event) => {
    if (allowAppClose) return;
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ['Cancelar', 'Fechar'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'PayrollAO',
      message: 'Tem a certeza que deseja fechar a aplicação?',
      detail: 'Qualquer trabalho não guardado pode ser perdido.',
    });
    if (choice === 1) {
      allowAppClose = true;
      mainWindow.close();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ============= IPC HANDLERS =============
ipcMain.handle('app:relaunch', () => {
  try {
    allowAppClose = true;
    app.relaunch();
    app.exit(0);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('activation:check', () => {
  return { isActivated: isAppActivated() };
});

ipcMain.handle('activation:activate', () => {
  return activateApp();
});

ipcMain.handle('ipfile:read', () => readIPFile());
ipcMain.handle('ipfile:write', (event, content) => writeIPFile(content));
ipcMain.handle('ipfile:parse', () => parseIPFile());

// ============= COMPANY IPC HANDLERS =============
ipcMain.handle('company:list', async () => {
  if (!isServerMode && serverAddress) {
    try {
      const response = await sendToServer({ action: 'listCompanies' });
      return response.data || [];
    } catch (err) {
      console.error('[Client] company:list FAILED:', err.message);
      return [];
    }
  }
  return ensureCompaniesRegistry();
});

ipcMain.handle('company:create', async (event, name) => {
  if (!isServerMode && serverAddress) {
    try {
      return await sendToServer({ action: 'createCompany', name });
    } catch (err) {
      console.error('[Client] company:create FAILED:', err.message);
      return { success: false, error: err.message };
    }
  }
  return createCompany(name);
});

ipcMain.handle('company:setActive', async (event, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      // Tell server which company this client is using
      return await sendToServer({ action: 'setCompany', companyId });
    } catch (err) {
      console.error('[Client] company:setActive FAILED:', err.message);
      return { success: false, error: err.message };
    }
  }
  // Server mode - just ensure the db is opened
  if (!db) {
    const reinit = initDatabase();
    if (!reinit.success) {
      return { success: false, error: reinit.error || 'Base de dados não ligada' };
    }
  }
  const targetDb = getCompanyDb(companyId);
  if (!targetDb) {
    const companies = loadCompaniesRegistry();
    const company = companies.find((c) => c.id === companyId);
    const dbFile = company?.dbFile || 'desconhecido';
    return {
      success: false,
      error: `Base de dados da empresa não encontrada (${dbFile}). Verifique o ficheiro IP e o caminho da BD.`,
    };
  }
  return { success: true };
});

ipcMain.handle('db:getStatus', async () => {
  const ipConfig = parseIPFile();
  
  // Test connection for client mode
  let clientConnected = false;
  let clientError = null;
  
  if (!isServerMode && serverAddress && wsClient) {
    clientConnected = wsClient.readyState === WebSocket.OPEN;
    if (!clientConnected) {
      clientError = 'WebSocket not connected';
    }
  }
  
  return {
    configured: ipConfig.valid,
    path: isServerMode ? dbPath : null,
    isServer: isServerMode,
    isClient: !isServerMode && !!serverAddress,
    serverAddress: serverAddress,
    exists: isServerMode && dbPath ? checkDatabaseExists(dbPath) : null,
    connected: isServerMode ? (db !== null) : clientConnected,
    wsServerRunning: wss !== null,
    wsPort: actualWsPort,
    wsClients: wss ? wss.clients.size : 0,
    wsClientConnected: wsClient ? wsClient.readyState === WebSocket.OPEN : false,
    error: ipConfig.error || clientError,
  };
});

ipcMain.handle('db:create', () => createNewDatabase());
ipcMain.handle('db:init', () => initDatabase());

// Database operations - route via WebSocket if client mode, with companyId support
ipcMain.handle('db:getAll', async (event, table, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      console.log(`[Client] getAll(${table}, company=${companyId || 'none'}) -> server`);
      const response = await sendToServer({ action: 'getAll', table, companyId });
      console.log(`[Client] getAll(${table}) <- ${(response.data || []).length} rows`);
      return response.data || [];
    } catch (err) {
      console.error(`[Client] getAll(${table}) FAILED:`, err.message);
      return [];
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbGetAll(table, targetDb);
});

ipcMain.handle('db:getById', async (event, table, id, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      const response = await sendToServer({ action: 'getById', table, id, companyId });
      return response.data || null;
    } catch (err) {
      console.error(`[Client] getById FAILED:`, err.message);
      return null;
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbGetById(table, id, targetDb);
});

ipcMain.handle('db:insert', async (event, table, data, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      console.log(`[Client] insert(${table}, company=${companyId || 'none'}) -> server`);
      return await sendToServer({ action: 'insert', table, data, companyId });
    } catch (err) {
      console.error(`[Client] insert FAILED:`, err.message);
      return { success: false, error: err.message };
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbInsert(table, data, targetDb, companyId);
});

ipcMain.handle('db:update', async (event, table, id, data, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      console.log(`[Client] update(${table}, ${id}, company=${companyId || 'none'}) -> server`);
      return await sendToServer({ action: 'update', table, id, data, companyId });
    } catch (err) {
      console.error(`[Client] update FAILED:`, err.message);
      return { success: false, error: err.message };
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbUpdate(table, id, data, targetDb, companyId);
});

ipcMain.handle('db:delete', async (event, table, id, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      console.log(`[Client] delete(${table}, ${id}, company=${companyId || 'none'}) -> server`);
      return await sendToServer({ action: 'delete', table, id, companyId });
    } catch (err) {
      console.error(`[Client] delete FAILED:`, err.message);
      return { success: false, error: err.message };
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbDelete(table, id, targetDb, companyId);
});

ipcMain.handle('db:query', async (event, sql, params, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      const response = await sendToServer({ action: 'query', sql, params, companyId });
      return response.data || [];
    } catch (err) {
      console.error(`[Client] query FAILED:`, err.message);
      return [];
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbQuery(sql, params, targetDb);
});

ipcMain.handle('db:export', async (event, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      const response = await sendToServer({ action: 'export', companyId });
      return response.data;
    } catch (err) {
      return null;
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbExportAll(targetDb);
});

ipcMain.handle('db:import', async (event, data, companyId) => {
  if (!isServerMode && serverAddress) {
    try {
      return await sendToServer({ action: 'import', data, companyId });
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
  const targetDb = companyId ? getCompanyDb(companyId) : db;
  return dbImportAll(data, targetDb, companyId);
});

ipcMain.handle('db:testConnection', async () => {
  if (!isServerMode && serverAddress) {
    try {
      const response = await sendToServer({ action: 'ping' });
      return { success: response.success === true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
  return { success: db !== null };
});

// ============= PRINTING (ELECTRON) =============
// Show a preview window first, then trigger print when user clicks print button
ipcMain.handle('print:html', async (event, html, options = {}) => {
  return await new Promise((resolve) => {
    let printWin = null;

    try {
      printWin = new BrowserWindow({
        show: true,
        width: 900,
        height: 700,
        parent: mainWindow || undefined,
        title: 'Pré-visualização de Impressão',
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
        },
      });

      // Wrap HTML with print controls at the top
      const wrappedHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Pré-visualização de Impressão</title>
  <style>
    .print-toolbar {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      background: #333;
      color: white;
      padding: 12px 20px;
      display: flex;
      gap: 12px;
      align-items: center;
      z-index: 99999;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    }
    .print-toolbar button {
      background: #007bff;
      color: white;
      border: none;
      padding: 8px 20px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 14px;
      font-weight: 500;
    }
    .print-toolbar button:hover {
      background: #0056b3;
    }
    .print-toolbar button.cancel {
      background: #6c757d;
    }
    .print-toolbar button.cancel:hover {
      background: #545b62;
    }
    .print-toolbar span {
      flex: 1;
      font-size: 14px;
    }
    .print-content {
      margin-top: 60px;
      padding: 20px;
    }
    @media print {
      .print-toolbar { display: none !important; }
      .print-content { margin-top: 0 !important; padding: 0 !important; }
    }
  </style>
</head>
<body>
  <div class="print-toolbar">
    <span>Pré-visualização do documento | Document Preview</span>
    <button onclick="window.print()">🖨️ Imprimir / Print</button>
    <button class="cancel" onclick="window.close()">✕ Fechar / Close</button>
  </div>
  <div class="print-content">
    ${html}
  </div>
</body>
</html>`;

      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(wrappedHtml);

      printWin.webContents.once('did-finish-load', async () => {
        try {
          // Wait for images and fonts to load
          await printWin.webContents.executeJavaScript(
            '(async () => {' +
            '  try { await document.fonts?.ready; } catch (e) {}' +
            '  const imgs = Array.from(document.images || []);' +
            '  await Promise.all(imgs.map(img => {' +
            '    if (img.complete) return Promise.resolve();' +
            '    return new Promise(res => { img.onload = res; img.onerror = res; });' +
            '  }));' +
            '  return true;' +
            '})();'
          );
        } catch (e) {}

        // Focus the print window
        printWin.show();
        printWin.focus();
      });

      // When window closes, resolve as success (user either printed or cancelled)
      printWin.on('closed', () => {
        resolve({ success: true });
      });

      printWin.webContents.once('did-fail-load', (e, errorCode, errorDescription) => {
        try { printWin.close(); } catch (err) {}
        resolve({ success: false, error: errorCode + ': ' + errorDescription });
      });

      printWin.loadURL(dataUrl);
    } catch (err) {
      try { printWin?.close(); } catch (e) {}
      resolve({ success: false, error: err.message || String(err) });
    }
  });
});

ipcMain.handle('network:getLocalIPs', () => getLocalIPAddresses());
ipcMain.handle('network:getInstallPath', () => INSTALL_DIR);
ipcMain.handle('network:getIPFilePath', () => IP_FILE_PATH);
ipcMain.handle('network:getComputerName', () => os.hostname());

// ============= ASSISTANT AI (online, no CORS) =============
ipcMain.handle('assistant:saveBuiltinConfig', (_event, payload = {}) => {
  try {
    return saveBuiltinConfig(payload || {});
  } catch (error) {
    return { success: false, error: error?.message || String(error) };
  }
});

ipcMain.handle('assistant:builtinStatus', () => {
  try {
    return { success: true, ...getBuiltinAssistantStatus(app.getPath('userData')) };
  } catch (error) {
    return { success: false, configured: false, error: error?.message || String(error) };
  }
});

ipcMain.handle('assistant:chatBuiltin', async (_event, payload = {}) => {
  try {
    const system = String(payload.system || '');
    const question = String(payload.question || '');
    if (!question) return { success: false, error: 'Missing question' };
    return await chatBuiltin(app.getPath('userData'), { system, question });
  } catch (error) {
    console.error('[Assistant] builtin chat failed:', error);
    return { success: false, error: error?.message || String(error) };
  }
});

ipcMain.handle('assistant:chat', async (_event, payload = {}) => {
  try {
    const provider = String(payload.provider || '');
    const apiKey = String(payload.apiKey || '').trim();
    const system = String(payload.system || '');
    const question = String(payload.question || '');
    if (!question) return { success: false, error: 'Missing question' };

    if (provider === 'builtin') {
      return await chatBuiltin(app.getPath('userData'), { system, question });
    }

    if (!apiKey) return { success: false, error: 'Missing API key' };

    if (provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `${system}\n\nPergunta do utilizador:\n${question}` }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 900 },
        }),
      });
      const raw = await res.text();
      if (!res.ok) return { success: false, error: `Gemini ${res.status}: ${raw.slice(0, 200)}` };
      const data = JSON.parse(raw);
      const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
      if (!text) return { success: false, error: 'Gemini empty response' };
      return { success: true, text, provider: 'gemini' };
    }

    let baseUrl = '';
    let model = '';
    if (provider === 'openai') {
      baseUrl = 'https://api.openai.com/v1';
      model = 'gpt-4o-mini';
    } else if (provider === 'groq') {
      baseUrl = 'https://api.groq.com/openai/v1';
      model = 'llama-3.3-70b-versatile';
    } else {
      return { success: false, error: `Unknown provider: ${provider}` };
    }

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        max_tokens: 900,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: question },
        ],
      }),
    });
    const raw = await res.text();
    if (!res.ok) return { success: false, error: `${provider} ${res.status}: ${raw.slice(0, 200)}` };
    const data = JSON.parse(raw);
    const text = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!text) return { success: false, error: `${provider} empty response` };
    return { success: true, text, provider };
  } catch (error) {
    console.error('[Assistant] chat failed:', error);
    return { success: false, error: error?.message || String(error) };
  }
});

// ============= AUTO-UPDATER HANDLERS =============
ipcMain.handle('updater:check', async () => {
  try {
    const result = await autoUpdater.checkForUpdates();
    return { success: true, updateInfo: result?.updateInfo };
  } catch (error) {
    console.error('[Updater] Check failed:', error);
    return { success: false, error: formatUpdaterError(error) };
  }
});

ipcMain.handle('updater:download', async () => {
  try {
    await autoUpdater.downloadUpdate();
    return { success: true };
  } catch (error) {
    console.error('[Updater] Download failed:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('updater:install', () => {
  allowAppClose = true;
  autoUpdater.quitAndInstall(false, true);
});

ipcMain.handle('updater:getVersion', () => {
  return app.getVersion();
});

// Auto-updater event handlers
autoUpdater.on('checking-for-update', () => {
  console.log('[Updater] Checking for update...');
  mainWindow?.webContents.send('updater:status', { status: 'checking' });
});

autoUpdater.on('update-available', (info) => {
  console.log('[Updater] Update available:', info.version);
  mainWindow?.webContents.send('updater:status', { 
    status: 'available', 
    version: info.version,
    releaseDate: info.releaseDate,
    releaseNotes: info.releaseNotes
  });
});

autoUpdater.on('update-not-available', (info) => {
  console.log('[Updater] No update available, current version is latest');
  mainWindow?.webContents.send('updater:status', { 
    status: 'not-available',
    version: info.version 
  });
});

autoUpdater.on('download-progress', (progress) => {
  console.log(`[Updater] Download progress: ${Math.round(progress.percent)}%`);
  mainWindow?.webContents.send('updater:status', { 
    status: 'downloading',
    percent: progress.percent,
    transferred: progress.transferred,
    total: progress.total
  });
});

autoUpdater.on('update-downloaded', (info) => {
  console.log('[Updater] Update downloaded:', info.version);
  mainWindow?.webContents.send('updater:status', { 
    status: 'downloaded',
    version: info.version
  });
});

autoUpdater.on('error', (error) => {
  console.error('[Updater] Error:', error);
  mainWindow?.webContents.send('updater:status', { 
    status: 'error',
    error: formatUpdaterError(error)
  });
});

// ============= APP LIFECYCLE =============
app.whenReady().then(() => {
  if (process.platform === 'win32') {
    // Packaged keeps stable id. Dev uses a distinct id so Windows does NOT
    // reuse the Start Menu / installed PayrollAO.exe shortcut icon (old PAO).
    app.setAppUserModelId(
      app.isPackaged ? 'com.payrollao.app' : 'com.payrollao.app.live'
    );
  }

  initDatabase();
  createWindow();

  // Check for updates after window is ready (delay to not slow down startup)
  setTimeout(() => {
    if (app.isPackaged) {
      console.log('[Updater] Checking for updates on startup...');
      autoUpdater.checkForUpdates().catch(err => {
        console.log('[Updater] Startup check failed (normal in dev):', err.message);
      });
    } else {
      console.log('[Updater] Skipping update check in development mode');
    }
  }, 5000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // Cleanup - close all company databases
  companyDatabases.forEach((entry, companyId) => {
    try {
      if (entry.db) entry.db.close();
      console.log(`[Companies] Closed database for ${entry.name || companyId}`);
    } catch (e) {}
  });
  companyDatabases.clear();
  
  if (db) {
    try { db.close(); } catch (e) {}
    db = null;
  }
  if (httpServer) {
    try { httpServer.close(); } catch (e) {}
    httpServer = null;
  }
  if (wss) {
    try { wss.close(); } catch (e) {}
    wss = null;
  }
  if (wsClient) {
    try { wsClient.close(); } catch (e) {}
    wsClient = null;
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
