/**
 * Terminal Service - one throwaway pod and one exec'd shell per session
 */
import { EventEmitter } from 'events';
import { networkInterfaces } from 'os';
import { PassThrough, Writable } from 'stream';
import type { WebSocket } from 'ws';
import type { V1Pod } from '@kubernetes/client-node';
import { buildTerminalPod, TERMINAL_CONTAINER, TERMINAL_POD_PREFIXES } from '../k9s/terminal-pod';
import { createExec, createPod, deletePod, getPod, listPods } from '../utils/k8s';
import { getK9sConfig, getServerConfig, getTerminalConfig } from '../config/app-config';
import { createLogger } from '../utils/logger';

const logger = createLogger('terminal-service');

const POD_POLL_MS = 500;
const POD_START_TIMEOUT_MS = 60_000; // allows for a first image pull

/** Set up, then hand over to an interactive shell, which inherits the process limit. */
const SHELL_COMMAND = [
  '/bin/sh',
  '-c',
  [
    'ulimit -u 256', // stops a fork bomb
    // RBAC already refuses changes; this stops k9s from offering them
    'mkdir -p "$K9S_CONFIG_DIR" && printf "k9s:\\n  readOnly: true\\n" > "$K9S_CONFIG_DIR/config.yaml"',
    'exec /bin/sh'
  ].join('; ')
];

/**
 * Checks from inside the pod that its network policy is really being enforced: it must
 * reach the Kubernetes API (which proves the check itself works) but neither this API nor
 * the internet. A cluster can accept a policy and silently ignore it, for example when it
 * is a Cilium policy and Cilium doesn't run the pod network.
 *
 * It must also be alone on IPv6. Linux gives every pod an fe80:: address, even in an
 * IPv4-only cluster, and k3s enforces no policy on it, so the node and every other pod
 * would be open. A ping to all neighbours is answered by the pod itself (which proves the
 * ping works) and should be answered by nobody else. The bootstrap chart's
 * host/no-pod-ipv6.sh is what makes that true.
 */
const ISOLATION_ATTEMPTS = 6;
const OPEN_OVER_IPV6 = 7;
const isolationCheck = (address: string, port: number) => [
  '/bin/sh',
  '-c',
  [
    'reach() { nc -z -w 2 "$1" "$2" </dev/null >/dev/null 2>&1; }',
    'has_ipv6() { grep -qv " lo$" /proc/net/if_inet6 2>/dev/null; }',
    '{ has_ipv6 && ping -6 -c 2 -w 3 ff02::1%eth0 >/tmp/neighbours 2>&1; } & ping=$!',
    'reach "$KUBERNETES_SERVICE_HOST" "$KUBERNETES_SERVICE_PORT" || exit 3',
    `reach ${address} ${port} && exit 4`,
    'reach 1.1.1.1 443 && exit 5',
    'wait $ping; has_ipv6 || exit 0',
    'answers=$(sed -n "s/.* from \\(.*\\): seq=.*/\\1/p" /tmp/neighbours | sort -u | wc -l); rm -f /tmp/neighbours',
    '[ "$answers" -ge 1 ] || exit 6',
    `[ "$answers" -eq 1 ] || exit ${OPEN_OVER_IPV6}`
  ].join('\n')
];

/** This API's own address, which any pod could reach if nothing stopped it. */
function ownAddress(): string {
  const address = Object.values(networkInterfaces()).flat().find((a) => a?.family === 'IPv4' && !a.internal)?.address;
  if (!address) throw new Error('Could not find an address to check isolation against');
  return address;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Where the pod's output goes. The Kubernetes client treats a stdout with `columns`,
 * `rows` and a 'resize' event as a real terminal and forwards its size to the pod.
 */
class TerminalOutput extends Writable {
  constructor(public columns: number, public rows: number, private onOutput: (data: Buffer) => void) {
    super();
  }

  _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.onOutput(chunk);
    done();
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.emit('resize');
  }
}

/**
 * Events: 'data' (Buffer of terminal output), 'ended' (the shell exited or dropped)
 */
export class TerminalSession extends EventEmitter {
  private readonly stdin = new PassThrough();
  private readonly output: TerminalOutput;
  private readonly namespace = getK9sConfig().namespace;
  private podName: string | null = null;
  private connection: WebSocket | null = null;
  private ready = false;
  private closing: Promise<void> | null = null;

  constructor(public readonly sessionId: string, cols: number, rows: number) {
    super();
    this.output = new TerminalOutput(cols, rows, (data) => this.emit('data', data));
  }

  /** Create the pod, wait for it, and open a shell. Throws if any step fails. */
  async start(): Promise<void> {
    const manifest = buildTerminalPod(getK9sConfig(), getTerminalConfig().maxSessionTime / 1000);
    const pod = await createPod(this.namespace, manifest);
    this.podName = pod.metadata!.name!;

    // The visitor may leave at any point below; whoever notices last deletes the pod
    if (this.closing) return this.deletePod();
    await this.waitUntilRunning(this.podName);
    if (this.closing) return;
    await this.waitUntilIsolated(this.podName);
    if (this.closing) return;

    const connection = (await createExec().exec(
      this.namespace,
      this.podName,
      TERMINAL_CONTAINER,
      SHELL_COMMAND,
      this.output,
      null, // a TTY has no separate stderr
      this.stdin,
      true
    )) as WebSocket;
    this.connection = connection;
    if (this.closing) return connection.close();

    connection.on('close', () => {
      this.ready = false;
      if (!this.closing) this.emit('ended');
    });
    this.ready = true;
  }

  private async waitUntilRunning(name: string): Promise<void> {
    const deadline = Date.now() + POD_START_TIMEOUT_MS;
    while (!this.closing) {
      const { status } = await getPod(this.namespace, name);
      if (status?.phase === 'Running') return;
      if (status?.phase === 'Failed') {
        throw new Error(`Pod ${name} failed: ${status.message || status.reason || 'unknown reason'}`);
      }
      if (Date.now() > deadline) throw new Error(`Pod ${name} was not running after ${POD_START_TIMEOUT_MS / 1000}s`);
      await sleep(POD_POLL_MS);
    }
  }

  /** Refuse to hand over a shell that could reach more than the Kubernetes API. */
  private async waitUntilIsolated(name: string): Promise<void> {
    const command = isolationCheck(ownAddress(), getServerConfig().port);
    let result = '';
    // Policies can take a moment to apply to a new pod
    for (let attempt = 0; attempt < ISOLATION_ATTEMPTS && !this.closing; attempt++) {
      if (attempt) await sleep(1000);
      result = await this.runCheck(name, command);
      if (result === 'Success') return;
      if (result.endsWith(`exit code ${OPEN_OVER_IPV6}`)) break; // no policy will change this
    }
    if (!this.closing) throw new Error(`Pod ${name} is not isolated from the network: ${result}`);
  }

  /** Run a command in the pod and return 'Success', or why it failed. */
  private runCheck(name: string, command: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => resolve('the check timed out'), 15_000);
      const discard = new Writable({ write: (_chunk, _encoding, done) => done() });
      createExec()
        .exec(this.namespace, name, TERMINAL_CONTAINER, command, discard, discard, null, false, (status) => {
          clearTimeout(timeout);
          resolve(status.status === 'Success' ? 'Success' : status.message ?? 'unknown reason');
        })
        .catch((error) => {
          clearTimeout(timeout);
          reject(error);
        });
    });
  }

  write(data: string): void {
    if (this.ready) this.stdin.write(data);
  }

  resize(cols: number, rows: number): void {
    this.output.resize(cols, rows);
  }

  /** Input accepted from the visitor that the pod hasn't taken yet, in bytes. */
  get inputBacklog(): number {
    return this.connection?.bufferedAmount ?? 0;
  }

  pauseOutput(): void {
    this.connection?.pause();
  }

  resumeOutput(): void {
    this.connection?.resume();
  }

  /** Close the shell and delete the pod. Safe to call more than once. */
  close(): Promise<void> {
    if (!this.closing) {
      this.ready = false;
      this.closing = Promise.resolve().then(async () => {
        this.connection?.close();
        this.stdin.end();
        await this.deletePod();
        this.emit('closed');
      });
    }
    return this.closing;
  }

  private async deletePod(): Promise<void> {
    const name = this.podName;
    if (!name) return;
    this.podName = null;
    try {
      await deletePod(this.namespace, name);
    } catch (error) {
      // The reaper and the pod's own deadline will catch it
      logger.error('Could not delete terminal pod', { pod: name, error: String(error) });
    }
  }

  get isActive(): boolean {
    return this.ready;
  }
}

/**
 * Terminal Service Manager - tracks sessions and clears up abandoned pods
 */
export class TerminalService {
  private sessions = new Map<string, TerminalSession>();
  private sessionCounter = 0;

  createSession(cols: number, rows: number): TerminalSession {
    const sessionId = `terminal-${++this.sessionCounter}-${Date.now()}`;
    const session = new TerminalSession(sessionId, cols, rows);
    session.on('closed', () => this.sessions.delete(sessionId));
    this.sessions.set(sessionId, session);
    return session;
  }

  getAllSessions(): TerminalSession[] {
    return Array.from(this.sessions.values());
  }

  getActiveSessionCount(): number {
    return this.getAllSessions().filter((s) => s.isActive).length;
  }

  async closeAllSessions(): Promise<void> {
    await Promise.all(this.getAllSessions().map((s) => s.close()));
  }

  /**
   * Delete terminal pods that have outlived any session, such as those left by a
   * crash or by earlier versions of this service, which never deleted theirs.
   */
  async reapAbandonedPods(): Promise<void> {
    const { namespace } = getK9sConfig();
    const oldest = Date.now() - getTerminalConfig().maxSessionTime;

    const isAbandoned = ({ metadata, status }: V1Pod) =>
      TERMINAL_POD_PREFIXES.includes(metadata?.generateName ?? '') &&
      !metadata?.ownerReferences?.length &&
      !metadata?.deletionTimestamp &&
      (['Failed', 'Succeeded'].includes(status?.phase ?? '') ||
        new Date(metadata?.creationTimestamp ?? Date.now()).getTime() < oldest);

    try {
      const names = (await listPods(namespace)).filter(isAbandoned).map((pod) => pod.metadata!.name!);
      await Promise.all(names.map((name) => deletePod(namespace, name)));
      if (names.length) logger.info('Deleted abandoned terminal pods', { count: names.length });
    } catch (error) {
      logger.warn('Could not check for abandoned terminal pods', { error: String(error) });
    }
  }
}
