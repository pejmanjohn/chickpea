import type { ToolInputSchema } from '@flue/runtime';
import type { ManagedCapabilitySemanticOverride } from '../../activity/semantic.ts';
import type { ComposioManifest } from './composio-manifests.ts';
import type { ReachKey } from '../agent-reach.ts';
export type ManagedAccessLane = 'read' | 'write';

export type ManagedEffectClass =
  | 'read'
  | 'reversible_write'
  | 'external_publish'
  | 'spend_or_budget'
  | 'destructive'
  | 'administrative';

export interface ManagedCapabilityDefinition {
  /** Stable Chickpea capability ID. */
  id: string;
  /** Toolkit that owns this capability. */
  connectorToolkit: string;
  accessLane: ManagedAccessLane;
  effect: ManagedEffectClass;
  toolName: string;
  description: string;
  input: ToolInputSchema;
  maxResultBytes: number;
  /** Optional closed grammar correction; never rendered copy. */
  semantic?: ManagedCapabilitySemanticOverride;
  /** Human-readable change summary, required on non-read capabilities. No runtime gate reads it. */
  sideEffectLabel?: string;
  /**
   * Never among the capabilities Chickpea picks by default (ManagedConnectorCatalog.capabilities):
   * a connection holds it only when someone asked for it. A stored policy that lists it keeps it.
   */
  optIn?: true;
  /** Conservative provider quota reservation made before remote dispatch. */
  quota?: readonly {
    bucket: string;
    units: number;
  }[];
  /** A workspace file Chickpea freezes and validates before provider staging. */
  artifact?: {
    argument: string;
    mimeTypeArgument: string;
    maxBytes: number;
    allowedMimeTypes: readonly string[];
  };
}

export interface ManagedResourceDefinition {
  /** Closed durable key used by account and Agent-binding policy. */
  key: string;
  label: string;
  required: boolean;
  multiple: boolean;
  /** Chickpea-local handle accepted by the Agent-facing tool. */
  localArgument: string;
  /** Provider argument populated only inside the execution adapter. */
  providerArgument: string;
}

export interface ManagedConnectorDefinition {
  id: string;
  toolkit: string;
  providerId: string;
  label: string;
  description: string;
  securityDescription: string;
  /** What the provider's own sign-in screen lets a person choose, such as Notion pages. Signing in again changes it. */
  providerSelection?: { label: string };
  /** Several Agents' accounts may share one connected account. Its rows then change together. */
  sharedSignIn?: boolean;
  /**
   * Chickpea limits what an Agent reaches on this connector: the binding's
   * choice under this key. It is a limit, never an argument.
   */
  reach?: ReachKey;
  resources?: readonly ManagedResourceDefinition[];
  capabilities: readonly ManagedCapabilityDefinition[];
}

/**
 * What the catalog lists for a capability before its connector's detail
 * loads: everything but the tool's description and input schema.
 */
export type ManagedCapabilityHeader = Omit<ManagedCapabilityDefinition, 'description' | 'input'>;

/** What the catalog lists for a connector before its detail loads. */
export interface ManagedConnectorHeader extends Omit<ManagedConnectorDefinition, 'capabilities'> {
  capabilities: readonly ManagedCapabilityHeader[];
}

/**
 * A connector's whole definition, loaded on demand (see catalog/index.ts),
 * and for a Composio toolkit the manifest it was compiled from.
 */
export interface ConnectorDetail {
  connector: ManagedConnectorDefinition;
  manifest?: ComposioManifest;
}

export type ManagedProviderAvailabilityStatus =
  | 'ready'
  | 'missing_configuration'
  | 'unavailable';

export type ManagedProviderConfigurationCode =
  | 'api_key_missing'
  | 'auth_config_missing'
  | 'provider_prerequisite_missing';

export interface ManagedProviderAvailability {
  status: ManagedProviderAvailabilityStatus;
  missingConfiguration: ManagedProviderConfigurationCode[];
}

export type {
  ManagedAccountResourceConstraints,
  ManagedBindingResourceConstraints,
  ManagedResourceSelection,
} from '../../config/types.ts';
