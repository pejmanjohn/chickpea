import { errorFacts } from '../../observability/error-facts.ts';
import { GATEWAY_HTTP_SETTING, parseHttpDeliveryState } from './http-delivery.ts';
import { resolveSlackPublicUrl } from '../credentials.ts';
import { DurableObject, type DurableObjectState } from 'cloudflare:workers';

import { deploymentTenancy } from '../../config/installation-scope.ts';
import { getSettingsStore, type PlatformEnv } from '../../config/state-backend.ts';
import { tagStateStub } from '../../config/state-rpc.ts';
import { cloudflareWorkerVersionId } from '../../config/cloudflare-version.ts';
import { GATEWAY_BINDING_SETTING } from './client.ts';
import {
  GATEWAY_DURABLE_ADMISSION_CAPABILITY,
  GATEWAY_UI_INTERACTIONS_CAPABILITY,
} from './protocol.ts';
import { createGatewayDeploymentClient } from './runtime.ts';
import { emitGatewayDelivery } from '../../observability/runtime-latency.ts';
import { GatewayInboundAdmission } from './inbound-admission.ts';
import {
  GatewaySessionRunner,
  GatewaySessionRunnerSupervisor,
  reconcileGatewaySessionStatus,
  type GatewaySessionStatusSnapshot,
} from './session-runner.ts';

interface SlackGatewaySessionRpc {
  wake(): Promise<void>;
  restart(): Promise<void>;
  status(): Promise<GatewaySessionStatusSnapshot>;
  observe(): Promise<GatewaySessionStatusSnapshot>;
  confirmDelivery(deployedVersion?: string): Promise<GatewaySessionStatusSnapshot>;
}

/** Bound for the gateway's answer to a readiness ping; it normally takes <1 s. */
const GATEWAY_DELIVERY_CONFIRM_TIMEOUT_MS = 5_000;

/**
 * One Cloudflare Durable Object owns the deployment's outbound delivery
 * socket. A durable alarm restores it after eviction, independently of Worker
 * maintenance; while live, the runner rotates the outbound WebSocket.
 */
export class SlackGatewaySession extends DurableObject implements SlackGatewaySessionRpc {
  private supervisor: GatewaySessionRunnerSupervisor | undefined;
  /**
   * Socket intake shared by every runner this object creates, so its memory
   * of admitted deliveries survives socket rotation and reconnects.
   */
  private intake: GatewayInboundAdmission | undefined;
  private readonly state: DurableObjectState & {
    waitUntil(promise: Promise<unknown>): void;
  };

  constructor(ctx: DurableObjectState, rawEnv: unknown) {
    super(ctx, rawEnv);
    // The Cloudflare runtime exposes waitUntil on DurableObjectState; the
    // module-scoped cloudflare:workers declaration currently omits it while
    // @cloudflare/workers-types includes the runtime method.
    this.state = ctx as typeof this.state;
    console.info({ component: 'slack_gateway', event: 'session_object_started',
      versionId: cloudflareWorkerVersionId(this.env) ?? null });
  }

  async wake(): Promise<void> {
    // A deployment serving many installations has no shared-app session, so
    // this object disarms instead of retrying a store it cannot reach.
    if (deploymentTenancy(this.env as PlatformEnv) === 'installation') {
      await this.state.storage.deleteAlarm();
      return;
    }
    // Arm recovery before any remote read or connection attempt. In-memory
    // retry timers disappear with the object and cannot recover an eviction.
    // Do not postpone a pending alarm when Admin or maintenance also wakes us.
    if (await this.state.storage.getAlarm() === null) {
      await this.state.storage.setAlarm(Date.now() + 30_000);
    }
    const platformEnv = this.env as PlatformEnv;
    const binding = await getSettingsStore(platformEnv).getSetting(GATEWAY_BINDING_SETTING);
    if (!binding) {
      this.supervisor?.stop();
      this.supervisor = undefined;
      await this.state.storage.deleteAlarm();
      return;
    }
    const publicOrigin = await resolveSlackPublicUrl(platformEnv);
    try {
      if (publicOrigin && await createGatewayDeploymentClient(platformEnv).ensureHttpDelivery(publicOrigin)) {
        this.supervisor?.stop();
        this.supervisor = undefined;
        await this.state.storage.deleteAlarm();
        return;
      }
    } catch {
      console.warn({component:'slack_gateway',event:'http_registration_pending',versionId:cloudflareWorkerVersionId(this.env) ?? null});
      const delivery = parseHttpDeliveryState(await getSettingsStore(platformEnv).getSetting(GATEWAY_HTTP_SETTING));
      if (delivery?.mode === 'http') {
        this.supervisor?.stop();
        this.supervisor = undefined;
        throw new Error('HTTP delivery registration is pending.');
      }
      // Preserve service while preparing HTTP. The gateway remains the final
      // fence and refuses this socket if HTTP became active remotely.
    }
    if (!this.supervisor) {
      // The cross-object settings read can admit another wake. Keep its
      // supervisor so concurrent callers cannot leave orphan delivery sockets.
      this.supervisor ??= new GatewaySessionRunnerSupervisor(() => new GatewaySessionRunner({
        // A failed Durable Object RPC stub rejects subsequent calls too.
        // Reconnects must rebuild the stores captured by this client.
        client: () => createGatewayDeploymentClient(platformEnv),
        capabilities: [GATEWAY_DURABLE_ADMISSION_CAPABILITY, GATEWAY_UI_INTERACTIONS_CAPABILITY],
        waitUntil: (promise) => this.state.waitUntil(promise),
        onDiagnostic: (diagnostic) => console.warn({ component: 'slack_gateway',
          event: 'session_connection_failure', ...diagnostic }),
        admission: this.socketIntake(platformEnv),
      }));
    }
    await this.supervisor.ensureHealthy();
  }

  /**
   * Parallel across threads, ordered within one; Slack retries of an admitted
   * or in-flight delivery skip the store; this app's own messages, stream
   * edits, and reactions never reach it (see inbound-admission.ts).
   */
  private socketIntake(platformEnv: PlatformEnv): GatewayInboundAdmission {
    this.intake ??= new GatewayInboundAdmission({
      filterSelfGenerated: true,
      rememberDeliveries: true,
      now: () => Date.now(),
      admit: async (delivery) => {
        const result = await tagStateStub(platformEnv).admitGatewayDelivery(delivery);
        return result.ok ? result.value : 'rejected';
      },
      observe: (observation) => emitGatewayDelivery({
        transport: 'socket',
        receivedAt: observation.receivedAt,
        delivery: observation.delivery,
        session: this.supervisor?.snapshot(),
        outcome: observation.outcome,
        source: observation.source,
        filterReason: observation.filterReason,
        queueMs: observation.queueMs,
        admitMs: observation.admitMs,
        inFlight: observation.inFlight,
      }),
    });
    return this.intake;
  }

  async alarm(): Promise<void> {
    // getAlarm() is null while the alarm is executing. wake() persists the
    // next attempt before doing I/O, even if this attempt subsequently fails.
    await this.wake();
  }

  async restart(): Promise<void> {
    if (!this.supervisor) {
      await this.wake();
      return;
    }
    await this.supervisor.restart();
  }

  async status(): Promise<GatewaySessionStatusSnapshot> {
    await this.wake();
    return this.snapshot();
  }

  /**
   * Deployment readiness: status() plus a gateway round trip on the socket.
   * Local health keeps trusting a socket the gateway has dropped until the
   * heartbeat timeout, and an event sent then waits for Slack's retry about a
   * minute later. An unanswered probe restarts the session, so a later
   * readiness poll sees its replacement. HTTP delivery has no socket to probe.
   */
  async confirmDelivery(deployedVersion?: string): Promise<GatewaySessionStatusSnapshot> {
    // Cloudflare keeps a busy object on the code it started with, and this
    // one is never idle: its socket and the readiness polls keep it running
    // the previous version for minutes after a deploy. Restart onto the
    // deployed code; the next poll reaches the replacement.
    const versionId = cloudflareWorkerVersionId(this.env) ?? null;
    if (deployedVersion && versionId && deployedVersion !== versionId) {
      console.info({ component: 'slack_gateway', event: 'session_superseded', versionId, deployedVersion });
      this.supervisor?.stop();
      this.supervisor = undefined;
      this.state.abort(`Superseded by Worker version ${deployedVersion}`);
    }
    const status = await this.status();
    const supervisor = this.supervisor;
    if (!status.healthy || !supervisor) return status;
    if (await supervisor.confirmDelivery(GATEWAY_DELIVERY_CONFIRM_TIMEOUT_MS)) {
      console.info({ component: 'slack_gateway', event: 'session_confirmed',
        generation: status.generation, versionId });
      return status;
    }
    console.warn({ component: 'slack_gateway', event: 'session_unconfirmed',
      generation: status.generation, versionId });
    if (this.supervisor === supervisor) {
      this.state.waitUntil(supervisor.restart().catch(() => undefined));
    }
    return { ...status, healthy: false, phase: 'stale', detail: 'gateway_session_unconfirmed' };
  }

  /**
   * The current inbound-health snapshot without running the wake routine on
   * the caller's request path. Admin reads this on every Slack status view;
   * the wake routine (settings reads, delivery registration, session
   * supervision) still runs, in the background, so an evicted session
   * recovers from an Admin visit exactly as before.
   */
  async observe(): Promise<GatewaySessionStatusSnapshot> {
    this.state.waitUntil(this.wake().catch((error: unknown) => {
      console.warn({ component: 'slack_gateway', event: 'observe_wake_failed',
        detail: errorFacts(error),
        versionId: cloudflareWorkerVersionId(this.env) ?? null });
    }));
    return this.snapshot();
  }

  private async snapshot(): Promise<GatewaySessionStatusSnapshot> {
    const delivery = parseHttpDeliveryState(await getSettingsStore(this.env as PlatformEnv).getSetting(GATEWAY_HTTP_SETTING));
    if (delivery?.mode === 'http' && delivery.active) {
      return {healthy:true,phase:'healthy',detail:null,generation:null,versionId:cloudflareWorkerVersionId(this.env) ?? null};
    }
    const live = this.supervisor?.snapshot();
    if (live) {
      return {
        ...reconcileGatewaySessionStatus(live, undefined),
        versionId: cloudflareWorkerVersionId(this.env) ?? null,
      };
    }
    const persisted = await createGatewayDeploymentClient(this.env as PlatformEnv)
      .loadSessionCheckpoint();
    return {
      ...reconcileGatewaySessionStatus(undefined, persisted),
      versionId: cloudflareWorkerVersionId(this.env) ?? null,
    };
  }
}

interface SlackGatewaySessionNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): SlackGatewaySessionRpc;
}

export async function wakeCloudflareGatewaySession(
  rawEnv: Record<string, unknown>,
): Promise<void> {
  const namespace = rawEnv.SLACK_GATEWAY_SESSION as SlackGatewaySessionNamespace | undefined;
  // Custom Worker environments created before the shared-app lane may not
  // expose this binding yet. Maintenance must remain safe while the gateway
  // is unused; an actual shared-app setup still fails closed in the client.
  // A deployment serving many installations has no shared-app session.
  if (!namespace || deploymentTenancy(rawEnv) === 'installation') return;
  await namespace.get(namespace.idFromName('deployment')).wake();
}
