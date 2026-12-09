/**
 * Pure helpers for the RDS auto-start prevent Lambda.
 * No AWS SDK, Durable context, env, or clock dependencies.
 */

import {
  DB_CLUSTER_AUTO_START_EVENT,
  DB_INSTANCE_AUTO_START_EVENT,
  RDS_EVENT_SOURCE,
} from '../../settings/consts';

/**
 * Detail payload of an RDS auto-start event from EventBridge.
 */
export interface RdsAutoStartDetail {
  /** Event ID: RDS-EVENT-0154 (DB instance) or RDS-EVENT-0153 (DB cluster). */
  EventID: typeof DB_INSTANCE_AUTO_START_EVENT.eventId | typeof DB_CLUSTER_AUTO_START_EVENT.eventId;
  /** Resource type that emitted the event. */
  SourceType: typeof DB_INSTANCE_AUTO_START_EVENT.sourceType | typeof DB_CLUSTER_AUTO_START_EVENT.sourceType;
  /** ARN of the DB instance or cluster. */
  SourceArn: string;
  /** DB instance or cluster identifier from the event. */
  SourceIdentifier: string;
}

/**
 * RDS auto-start event as received from EventBridge.
 */
export interface RdsAutoStartEvent {
  'detail-type': typeof DB_INSTANCE_AUTO_START_EVENT.detailType | typeof DB_CLUSTER_AUTO_START_EVENT.detailType;
  'source': typeof RDS_EVENT_SOURCE;
  'detail': RdsAutoStartDetail;
}

/**
 * Tag-based filter parameters for the handler.
 */
export interface AutoStartParams {
  /** Tag key to match on the resource. */
  tagKey: string;
  /** Allowed tag values; the resource is processed only when its tag value is in this list. */
  tagValues: string[];
}

/**
 * Slack credentials stored in Secrets Manager.
 */
export interface SlackSecret {
  /** Slack bot or user OAuth token. */
  token: string;
  /** Channel ID or name to post notifications to. */
  channel: string;
}

/**
 * Normalized handler input: EventBridge event and tag filter parameters.
 */
export interface AutoStartPreventInput {
  event: RdsAutoStartEvent;
  params: AutoStartParams;
}

/**
 * Handler result when no stop action was taken.
 */
export interface NoOpResult {
  action: 'no-op';
  reason: 'tag not matched or not found' | 'already stopped' | 'member of cluster';
  status: string;
}

/**
 * Handler result when this invocation called StopDB* and the resource reached `stopped`.
 */
export interface StoppedResult {
  action: 'stopped';
  finalStatus: string;
  account: string;
  region: string;
  identifier: string;
}

/**
 * AWS-style tag (Key/Value).
 */
export interface Tag {
  Key?: string;
  Value?: string;
}

/**
 * State snapshot while waiting on RDS describe APIs.
 */
export interface WaitState {
  /** Current DB instance or cluster status. */
  status: string;
  /** DB instance or cluster identifier. */
  identifier: string;
  /** Tags from the describe response; present on the first wait check only. */
  tags?: Tag[];
  /**
   * Cluster identifier from DescribeDBInstances.
   * Set only for an instance that belongs to an Aurora or Multi-AZ DB cluster.
   */
  dbClusterIdentifier?: string;
}

/** Continue waiting with a delay. */
export interface ContinueWait {
  shouldContinue: true;
  delay: { minutes: number };
}

/** Stop waiting. */
export interface StopWait {
  shouldContinue: false;
}

/** Result of a durable waitStrategy. */
export type WaitStrategyResult = ContinueWait | StopWait;

/** RDS statuses the handler branches on, plus the fallback when a describe returns no resource. */
export const DB_STATUS = Object.freeze({
  AVAILABLE: 'available',
  STOPPED: 'stopped',
  UNKNOWN: 'unknown',
} as const);

/** Minutes between describe calls while the status can still change. */
export const WAIT_INTERVAL_MINUTES = 5;

/**
 * Statuses that will not become `available` or `stopped` by waiting.
 * `unknown` is the handler fallback when DescribeDB* returns no resource.
 */
export const UNSTOPPABLE_STATUSES = Object.freeze([
  DB_STATUS.UNKNOWN,
  'deleting',
  'failed',
  'inaccessible-encryption-credentials',
  'incompatible-create',
  'incompatible-credentials',
  'incompatible-network',
  'incompatible-option-group',
  'incompatible-parameters',
  'incompatible-restore',
  'insufficient-capacity',
  'restore-error',
  'storage-full',
  'cloning-failed',
  'migration-failed',
] as const);

const UNSTOPPABLE_STATUS_SET = new Set<string>(UNSTOPPABLE_STATUSES);

/**
 * Returns true when the handler should describe again before it stops or gives up.
 *
 * Auto-start often applies pending maintenance (`upgrading`, `rebooting`, `maintenance`,
 * `storage-optimization`, and others) before the resource is `available`. Those statuses,
 * and any other status that is not a stop decision or {@link UNSTOPPABLE_STATUSES}, keep waiting.
 *
 * @param status - Current DB instance or cluster status.
 * @returns Whether another describe should run after {@link WAIT_INTERVAL_MINUTES}.
 */
export const shouldWaitForStatus = (status: string): boolean => {
  if (status === DB_STATUS.AVAILABLE) {
    return false;
  }
  if (status === DB_STATUS.STOPPED) {
    return false;
  }
  return !UNSTOPPABLE_STATUS_SET.has(status);
};

/**
 * Type guard for Slack credentials returned by `secretFetcher.getSecretValue`.
 *
 * aws-lambda-secret-fetcher ^0.11 returns parsed JSON when `format` is `json` (an array, object,
 * number, or boolean already placed in SecretString is returned as-is) and throws when the text
 * is not JSON, so callers must validate the parsed shape.
 *
 * @param value - Value returned from the secret fetcher.
 * @returns Whether value is a SlackSecret with non-empty token and channel.
 */
export const isSlackSecret = (value: unknown): value is SlackSecret => {
  if (typeof value !== 'object' || value == null) {
    return false;
  }
  if (!('token' in value) || !('channel' in value)) {
    return false;
  }
  return typeof value.token === 'string' &&
    value.token.length > 0 &&
    typeof value.channel === 'string' &&
    value.channel.length > 0;
};

/**
 * Type guard: input is `{ event, params }` as produced by the EventBridge target.
 *
 * @param input - Raw Lambda invocation payload.
 * @returns Whether input has non-null event and params.
 */
export const isAutoStartPreventInput = (input: unknown): input is AutoStartPreventInput => {
  if (typeof input !== 'object' || input == null) {
    return false;
  }
  if (!('event' in input) || !('params' in input)) {
    return false;
  }
  return input.event != null && input.params != null;
};

/**
 * Normalizes invocation input to {@link AutoStartPreventInput}.
 *
 * @param input - `{ event, params }` from EventBridge InputTransformer (or the same shape on direct Invoke).
 * @returns Event plus tag filter parameters.
 * @throws When the payload is not `{ event, params }`.
 */
export const normalizeInput = (input: unknown): AutoStartPreventInput => {
  if (isAutoStartPreventInput(input)) {
    return input;
  }
  throw new Error('Invalid input: expected { event, params }.');
};

/**
 * Returns true if the resource has a tag with the given key and a value in the allowed list.
 *
 * @param params - Tag key and allowed values.
 * @param tags - Resource tag list (e.g. from DescribeDBInstances / DescribeDBClusters).
 * @returns Whether the tag matches.
 */
export const matchTag = (params: AutoStartParams, tags?: Tag[]): boolean => {
  if (!tags || tags.length === 0) {
    return false;
  }
  const value = tags.find(t => t.Key === params.tagKey)?.Value;
  if (!value) {
    return false;
  }
  return params.tagValues.includes(value);
};

/**
 * Whether the EventBridge detail identifies a supported DB instance auto-start event.
 *
 * @param detailType - EventBridge detail-type.
 * @param detail - RDS event detail.
 * @returns True for RDS-EVENT-0154 on a DB instance.
 */
export const isDbInstanceAutoStart = (
  detailType: RdsAutoStartEvent['detail-type'],
  detail: RdsAutoStartDetail,
): boolean =>
  detailType === DB_INSTANCE_AUTO_START_EVENT.detailType &&
  detail.SourceType === DB_INSTANCE_AUTO_START_EVENT.sourceType &&
  detail.EventID === DB_INSTANCE_AUTO_START_EVENT.eventId;

/**
 * Whether the EventBridge detail identifies a supported DB cluster auto-start event.
 *
 * @param detailType - EventBridge detail-type.
 * @param detail - RDS event detail.
 * @returns True for RDS-EVENT-0153 on a cluster.
 */
export const isDbClusterAutoStart = (
  detailType: RdsAutoStartEvent['detail-type'],
  detail: RdsAutoStartDetail,
): boolean =>
  detailType === DB_CLUSTER_AUTO_START_EVENT.detailType &&
  detail.SourceType === DB_CLUSTER_AUTO_START_EVENT.sourceType &&
  detail.EventID === DB_CLUSTER_AUTO_START_EVENT.eventId;

/** RDS resource type targeted by a supported auto-start event. */
export type ResourceKind = 'instance' | 'cluster';

/**
 * Resolves which RDS resource type a supported auto-start event targets.
 *
 * @param detailType - EventBridge detail-type.
 * @param detail - RDS event detail.
 * @returns `instance` for RDS-EVENT-0154 on a DB instance; `cluster` for RDS-EVENT-0153 on a cluster.
 * @throws When the detail-type, SourceType, and EventID do not form a supported auto-start event.
 */
export const resolveResourceKind = (
  detailType: RdsAutoStartEvent['detail-type'],
  detail: RdsAutoStartDetail,
): ResourceKind => {
  if (isDbInstanceAutoStart(detailType, detail)) {
    return 'instance';
  }
  if (isDbClusterAutoStart(detailType, detail)) {
    return 'cluster';
  }
  throw new Error(
    `Unsupported event: detail-type=${detailType}, SourceType=${detail.SourceType}, EventID=${detail.EventID}`,
  );
};

/**
 * Returns true when the described DB instance belongs to a DB cluster.
 *
 * Aurora and Multi-AZ DB cluster members cannot be stopped with StopDBInstance.
 * The cluster auto-start event stops the cluster.
 *
 * @param state - Describe snapshot. `dbClusterIdentifier` is set only for instance describes.
 * @returns Whether the instance is a cluster member.
 */
export const isClusterMember = (state: WaitState): boolean => {
  const clusterIdentifier = state.dbClusterIdentifier;
  return clusterIdentifier !== undefined && clusterIdentifier.length > 0;
};

/**
 * Wait strategy while describing until the status is `available`, `stopped`, or unstoppable.
 * A cluster member ends the wait immediately so the handler can no-op.
 *
 * @param state - Latest wait state.
 * @returns Continue at {@link WAIT_INTERVAL_MINUTES} while {@link shouldWaitForStatus} is true; otherwise stop.
 */
export const waitStrategyUntilStable = (state: WaitState): WaitStrategyResult => {
  if (isClusterMember(state)) {
    return { shouldContinue: false };
  }
  if (shouldWaitForStatus(state.status)) {
    return { shouldContinue: true, delay: { minutes: WAIT_INTERVAL_MINUTES } };
  }
  return { shouldContinue: false };
};

/**
 * Wait strategy after StopDB* until the resource reaches `stopped`.
 *
 * @param state - Latest wait state.
 * @returns Stop when `stopped`; continue at {@link WAIT_INTERVAL_MINUTES} while the status can still change.
 * @throws When the status is `available` or {@link UNSTOPPABLE_STATUSES}, because the stop did not reach `stopped`.
 */
export const waitStrategyUntilStopped = (state: WaitState): WaitStrategyResult => {
  if (state.status === DB_STATUS.STOPPED) {
    return { shouldContinue: false };
  }
  if (shouldWaitForStatus(state.status)) {
    return { shouldContinue: true, delay: { minutes: WAIT_INTERVAL_MINUTES } };
  }
  throw new Error(`Unexpected status while waiting for stop: ${state.status}`);
};

/**
 * Decision after the first describe and a successful tag match.
 */
export type AfterTagMatchDecision =
  | { kind: 'stop' }
  | { kind: 'no-op'; result: NoOpResult }
  | { kind: 'error'; message: string };

/**
 * Decides the next action when tags matched and StopDB* has not been called yet.
 *
 * @param state - Status and identifier after waiting until the status is `available`, `stopped`, or unstoppable.
 * @returns Stop when `available`; no-op when already `stopped`; otherwise an error naming the
 * identifier and status, because StopDB* cannot be called from any other status.
 */
export const decideAfterTagMatch = (state: WaitState): AfterTagMatchDecision => {
  const { status, identifier } = state;
  if (status === DB_STATUS.AVAILABLE) {
    return { kind: 'stop' };
  }
  if (status === DB_STATUS.STOPPED) {
    return {
      kind: 'no-op',
      result: {
        action: 'no-op',
        reason: 'already stopped',
        status,
      },
    };
  }
  return {
    kind: 'error',
    message: `Cannot stop DB ${identifier}: status is ${status}, expected ${DB_STATUS.AVAILABLE} or ${DB_STATUS.STOPPED}.`,
  };
};

/**
 * Builds the no-op result used when tags do not match.
 *
 * @param status - Current resource status.
 * @returns No-op result with tag mismatch reason.
 */
export const tagMismatchNoOp = (status: string): NoOpResult => ({
  action: 'no-op',
  reason: 'tag not matched or not found',
  status,
});

/**
 * Builds the no-op result used when the instance belongs to a DB cluster.
 *
 * @param status - Current instance status.
 * @returns No-op result with the cluster-member reason.
 */
export const clusterMemberNoOp = (status: string): NoOpResult => ({
  action: 'no-op',
  reason: 'member of cluster',
  status,
});

/**
 * Parses region and account from an RDS resource ARN (`arn:aws:rds:region:account:...`).
 *
 * @param sourceArn - SourceArn from the RDS event detail.
 * @returns Region and account id segments.
 */
export const parseRdsSourceArn = (sourceArn: string): { region: string; account: string } => {
  const parts = sourceArn.split(':');
  return {
    region: parts[3] ?? '',
    account: parts[4] ?? '',
  };
};

/**
 * Arguments for the Slack stop-success notification.
 */
export interface SlackStopNotificationArgs {
  channel: string;
  sourceType: RdsAutoStartDetail['SourceType'];
  sourceIdentifier: string;
  account: string;
  region: string;
}

/**
 * Builds the Slack `chat.postMessage` payload after a successful stop.
 *
 * @param args - Channel and resource identity fields.
 * @returns Arguments suitable for `WebClient.chat.postMessage`.
 */
export const buildSlackStopNotification = (args: SlackStopNotificationArgs) => ({
  channel: args.channel,
  attachments: [
    {
      color: '#36a64f',
      pretext: `😴 Successfully stopped the automatically running RDS ${args.sourceType} ${args.sourceIdentifier}.`,
      fields: [
        {
          title: 'Account',
          value: args.account,
          short: true,
        },
        {
          title: 'Region',
          value: args.region,
          short: true,
        },
        {
          title: 'Type',
          value: args.sourceType,
          short: true,
        },
        {
          title: 'Identifier',
          value: args.sourceIdentifier,
          short: true,
        },
      ],
    },
  ],
});

/**
 * Builds the success result after StopDB* reached `stopped`.
 *
 * @param args - Final status and identity fields.
 * @returns StoppedResult for the handler return value.
 */
export const buildStoppedResult = (args: {
  finalStatus: string;
  account: string;
  region: string;
  identifier: string;
}): StoppedResult => ({
  action: 'stopped',
  finalStatus: args.finalStatus,
  account: args.account,
  region: args.region,
  identifier: args.identifier,
});
