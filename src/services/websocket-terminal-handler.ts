/**
 * WebSocket Terminal Handler - connects one browser to one terminal session
 *
 * Browser to server: JSON text, `init`, `data`, `resize` or `ping`.
 * Server to browser: binary frames are raw terminal output; text frames are JSON
 * `status` messages (`starting`, `ready` or `ended`).
 */
import { WebSocket } from 'ws';
import { TerminalService, TerminalSession } from './terminal-service';
import { FlowGate, type FlowLimits } from './flow-gate';
import { Logger } from '../utils/logger';

export interface WebSocketTerminalConfig {
  defaultCols: number;
  defaultRows: number;
  heartbeatInterval: number;
  maxIdleTime: number;
  maxSessionTime: number;
}

type ClientMessage =
  | { type: 'init' | 'resize'; cols?: unknown; rows?: unknown }
  | { type: 'data'; data?: unknown }
  | { type: 'ping' };

/** Far more than anyone types, and enough to paste a file. */
const INPUT_LIMITS: FlowLimits = { rate: 32 * 1024, burst: 256 * 1024 };
/** Plenty for k9s to redraw constantly, without letting `yes` take over a home connection. */
const OUTPUT_LIMITS: FlowLimits = { rate: 256 * 1024, burst: 1024 * 1024 };

/** The page asks for a session as soon as it connects. Anything slower is only holding a place. */
const INIT_TIMEOUT_MS = 10_000;

export type SessionState = 'starting' | 'ready' | 'ended';

/** Keep a client-supplied size within what a terminal can sensibly be. */
const clampSize = (value: unknown, fallback: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), 2), max) : fallback;

const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;

export function sendStatus(ws: WebSocket, state: SessionState, message: string): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'status', state, message }));
}

export class WebSocketTerminalHandler {
  private session: TerminalSession | null = null;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly input: FlowGate;
  private readonly output: FlowGate;
  private lastInput = Date.now();
  private responding = true;
  private finished = false;

  constructor(
    private ws: WebSocket,
    private terminalService: TerminalService,
    private config: WebSocketTerminalConfig,
    private logger: Logger
  ) {
    this.input = new FlowGate(INPUT_LIMITS, ws, () => this.session?.inputBacklog ?? 0);
    this.output = new FlowGate(
      OUTPUT_LIMITS,
      { pause: () => this.session?.pauseOutput(), resume: () => this.session?.resumeOutput() },
      () => ws.bufferedAmount
    );

    this.ws.on('message', (data) => {
      const raw = data.toString();
      this.handleMessage(raw);
      this.input.passed(raw.length);
    });
    this.ws.on('pong', () => { this.responding = true; });
    this.ws.on('close', () => this.finish());
    this.ws.on('error', (error) => {
      this.logger.error('WebSocket error', { error: String(error) });
      this.finish();
    });

    this.timers.push(
      setInterval(() => this.checkConnection(), config.heartbeatInterval),
      setTimeout(() => this.session || this.finish('No terminal was asked for.'), INIT_TIMEOUT_MS),
      setTimeout(
        () => this.finish(`Sessions last ${minutes(config.maxSessionTime)}, and this one is up.`),
        config.maxSessionTime
      )
    );
  }

  private handleMessage(raw: string): void {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw);
    } catch {
      return this.logger.warn('Ignored a message that is not JSON');
    }

    switch (message?.type) {
      case 'init':
        void this.startSession(message.cols, message.rows);
        break;
      case 'resize':
        this.session?.resize(...this.size(message.cols, message.rows));
        break;
      case 'data':
        if (typeof message.data === 'string') {
          this.lastInput = Date.now();
          this.session?.write(message.data);
        }
        break;
      case 'ping':
        break;
      default:
        this.logger.warn('Ignored a message of unknown type');
    }
  }

  private size(cols: unknown, rows: unknown): [number, number] {
    return [clampSize(cols, this.config.defaultCols, 500), clampSize(rows, this.config.defaultRows, 200)];
  }

  private async startSession(cols: unknown, rows: unknown): Promise<void> {
    if (this.session || this.finished) return; // one pod per connection, however often it asks

    const session = this.terminalService.createSession(...this.size(cols, rows));
    this.session = session;
    session.on('data', (data: Buffer) => {
      if (this.ws.readyState !== WebSocket.OPEN) return;
      this.ws.send(data, { binary: true });
      this.output.passed(data.length);
    });
    session.on('ended', () => this.finish('The shell exited.'));

    sendStatus(this.ws, 'starting', 'Starting a pod for you.');
    try {
      await session.start();
      if (this.finished) return;
      this.lastInput = Date.now();
      sendStatus(this.ws, 'ready', 'Connected.');
      this.logger.info('Terminal session ready', { sessionId: session.sessionId });
    } catch (error) {
      this.logger.error('Failed to start terminal session', { error: String(error) });
      this.finish('The pod didn’t start. Please try again in a minute.');
    }
  }

  private checkConnection(): void {
    if (Date.now() - this.lastInput > this.config.maxIdleTime) {
      return this.finish(`Closed after ${minutes(this.config.maxIdleTime)} without any typing.`);
    }
    if (!this.responding) {
      this.ws.terminate();
      return this.finish();
    }
    this.responding = false;
    this.ws.ping();
  }

  /** End the session, delete its pod and close the socket, telling the visitor why. */
  private finish(reason?: string): void {
    if (this.finished) return;
    this.finished = true;
    this.timers.forEach((timer) => clearTimeout(timer));
    this.input.open();
    this.output.open();
    void this.session?.close();
    if (reason) sendStatus(this.ws, 'ended', reason);
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(1000);
  }
}
