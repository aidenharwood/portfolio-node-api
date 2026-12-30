/**
 * K9s Terminal Server - accepts WebSocket connections for the public terminal
 */
import type { IncomingMessage, Server } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { TerminalService } from './terminal-service';
import { sendStatus, WebSocketTerminalHandler } from './websocket-terminal-handler';
import { createLogger } from '../utils/logger';
import { getTerminalConfig } from '../config/app-config';

const logger = createLogger('k9s-service');

const REAP_INTERVAL_MS = 5 * 60_000;

/** How many terminals can be opened in any ten minutes, by one visitor and by everyone. */
const OPENING_WINDOW_MS = 10 * 60_000;
const MAX_OPENED_BY_VISITOR = 6;
const MAX_OPENED_BY_ALL = 40;

/** The visitor's address: Cloudflare's header, then the ingress's, then the socket's. */
function clientAddress(req: IncomingMessage): string {
  const header = req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header[0] : header;
  return value?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

export class K9sTerminalServer {
  private wss: WebSocketServer | null = null;
  private terminalService = new TerminalService();
  private connections = new Map<WebSocket, string>();
  private openings: { address: string; at: number }[] = [];
  private reaper: NodeJS.Timeout | null = null;

  constructor() {
    this.setupGracefulShutdown();
  }

  start(server: Server): void {
    const config = getTerminalConfig();

    this.wss = new WebSocketServer({
      server,
      path: '/k9s',
      maxPayload: 64 * 1024,
      verifyClient: ({ origin }: { origin: string }) => config.allowedOrigins.includes(origin)
    });
    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));

    void this.terminalService.reapAbandonedPods();
    this.reaper = setInterval(() => void this.terminalService.reapAbandonedPods(), REAP_INTERVAL_MS);

    logger.info('Terminal WebSocket server started', { path: '/k9s', maxSessions: config.maxSessions });
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const config = getTerminalConfig();
    const address = clientAddress(req);

    const refusal = this.reasonToRefuse(address, config.maxSessions);
    if (refusal) {
      sendStatus(ws, 'ended', refusal);
      ws.close(1013);
      return;
    }

    const connectionId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    this.connections.set(ws, address);
    this.openings.push({ address, at: Date.now() });
    ws.on('close', () => {
      this.connections.delete(ws);
      logger.info('Terminal connection closed', { connectionId, remaining: this.connections.size });
    });
    logger.info('New terminal connection', { connectionId, active: this.connections.size });

    new WebSocketTerminalHandler(ws, this.terminalService, config, logger.child({ connectionId }));
  }

  private reasonToRefuse(address: string, maxSessions: number): string | null {
    const since = Date.now() - OPENING_WINDOW_MS;
    this.openings = this.openings.filter(({ at }) => at > since);

    if ([...this.connections.values()].includes(address)) {
      return 'You already have a terminal open. Close that one first.';
    }
    if (this.connections.size >= maxSessions) {
      return 'Every terminal is in use right now. Please try again in a few minutes.';
    }
    if (
      this.openings.length >= MAX_OPENED_BY_ALL ||
      this.openings.filter((opening) => opening.address === address).length >= MAX_OPENED_BY_VISITOR
    ) {
      return 'That’s a lot of terminals. Please try again in ten minutes.';
    }
    return null;
  }

  getStats() {
    return {
      activeConnections: this.connections.size,
      activeSessions: this.terminalService.getActiveSessionCount(),
      allSessions: this.terminalService.getAllSessions().map(({ sessionId, isActive }) => ({ sessionId, isActive }))
    };
  }

  /** Tell visitors, close every session and wait for their pods to be deleted. */
  async shutdown(): Promise<void> {
    logger.info('Shutting down terminal server');
    if (this.reaper) clearInterval(this.reaper);
    for (const ws of this.connections.keys()) {
      sendStatus(ws, 'ended', 'The server is restarting. Please reconnect in a moment.');
      ws.close(1001);
    }
    await this.terminalService.closeAllSessions();
    this.wss?.close();
  }

  private setupGracefulShutdown(): void {
    const stop = (code: number) => this.shutdown().finally(() => process.exit(code));

    process.on('SIGTERM', () => stop(0));
    process.on('SIGINT', () => stop(0));
    process.on('uncaughtException', (error) => {
      logger.error('Uncaught exception', { error: error.stack ?? String(error) });
      stop(1);
    });
    process.on('unhandledRejection', (reason) => {
      logger.error('Unhandled rejection', { reason: String(reason) });
      stop(1);
    });
  }
}

let serverInstance: K9sTerminalServer | null = null;

/** Get or create the terminal server instance */
export function getK9sTerminalServer(): K9sTerminalServer {
  if (!serverInstance) {
    serverInstance = new K9sTerminalServer();
  }
  return serverInstance;
}
