import { withDurableExecution, DurableContext } from '@aws/durable-execution-sdk-js';
import {
  RDSClient,
  DescribeDBInstancesCommand,
  DescribeDBClustersCommand,
  StopDBInstanceCommand,
  StopDBClusterCommand,
} from '@aws-sdk/client-rds';
import { WebClient } from '@slack/web-api';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { secretFetcher } from 'aws-lambda-secret-fetcher';
import { StrictEnvResolver, StrictEnvType } from 'strict-env-resolver';
import {
  buildSlackStopNotification,
  buildStoppedResult,
  clusterMemberNoOp,
  DB_STATUS,
  decideAfterTagMatch,
  isClusterMember,
  isSlackSecret,
  matchTag,
  normalizeInput,
  NoOpResult,
  parseRdsSourceArn,
  ResourceKind,
  resolveResourceKind,
  WaitState,
  SlackSecret,
  StoppedResult,
  Tag,
  tagMismatchNoOp,
  waitStrategyUntilStable,
  waitStrategyUntilStopped,
} from './core/auto-start-prevent.predicates';
import { AUTO_START_PREVENT_FAILED_LOG_TERM } from '../settings/consts';

/** TCP connect timeout for one RDS API call. A hung connect must not occupy the invocation. */
const RDS_CONNECTION_TIMEOUT_MS = 5_000;

/** Timeout for one RDS `send()`, including the response body. */
const RDS_REQUEST_TIMEOUT_MS = 30_000;

/** Shared RDS client for describe and stop API calls. Exported so the handler test can read its HTTP timeouts. */
export const rdsClient = new RDSClient({
  requestHandler: new NodeHttpHandler({
    connectionTimeout: RDS_CONNECTION_TIMEOUT_MS,
    requestTimeout: RDS_REQUEST_TIMEOUT_MS,
  }),
});

/**
 * Per-request timeout for Slack API calls.
 * The WebClient default is no timeout with ~30 minutes of retries, which exceeds the Lambda invocation timeout.
 */
const SLACK_REQUEST_TIMEOUT_MS = 30_000;

/** Slack retries after the first attempt, kept within the Lambda invocation timeout. */
const SLACK_RETRIES = 2;

/** Durable step names for StopDB*; kept per resource kind so existing execution histories still replay. */
const STOP_STEP_NAMES = Object.freeze({
  instance: 'stop-db-instance',
  cluster: 'stop-db-cluster',
} as const);

/**
 * Describes the DB instance or cluster and returns its status, identifier, and tags.
 * An instance describe also returns `dbClusterIdentifier` when the instance belongs to a cluster.
 * Falls back to `unknown`, the requested identifier, and no tags when the response has no resource.
 *
 * @param kind - Resource type to describe.
 * @param identifier - DB instance or cluster identifier.
 * @returns Wait state including the resource TagList.
 */
const describeResource = async (kind: ResourceKind, identifier: string): Promise<WaitState> => {
  if (kind === 'instance') {
    const res = await rdsClient.send(
      new DescribeDBInstancesCommand({
        DBInstanceIdentifier: identifier,
      }),
    );
    const db = res.DBInstances?.[0];
    return {
      status: db?.DBInstanceStatus ?? DB_STATUS.UNKNOWN,
      identifier: db?.DBInstanceIdentifier ?? identifier,
      tags: (db?.TagList ?? []) as Tag[],
      dbClusterIdentifier: db?.DBClusterIdentifier,
    };
  }

  const res = await rdsClient.send(
    new DescribeDBClustersCommand({
      DBClusterIdentifier: identifier,
    }),
  );
  const cluster = res.DBClusters?.[0];
  return {
    status: cluster?.Status ?? DB_STATUS.UNKNOWN,
    identifier: cluster?.DBClusterIdentifier ?? identifier,
    tags: (cluster?.TagList ?? []) as Tag[],
  };
};

/**
 * Calls StopDBInstance or StopDBCluster.
 *
 * @param kind - Resource type to stop.
 * @param identifier - DB instance or cluster identifier.
 */
const stopResource = async (kind: ResourceKind, identifier: string): Promise<void> => {
  if (kind === 'instance') {
    await rdsClient.send(
      new StopDBInstanceCommand({
        DBInstanceIdentifier: identifier,
      }),
    );
    return;
  }

  await rdsClient.send(
    new StopDBClusterCommand({
      DBClusterIdentifier: identifier,
    }),
  );
};

/**
 * Durable Lambda handler for RDS auto-start prevention.
 *
 * Workflow:
 * 1. Wait 1 minute, then wait on DescribeDB* until the status is `available`, `stopped`, or unstoppable. A cluster member ends this wait immediately.
 * 2. If the instance belongs to a DB cluster, return a member-of-cluster {@link NoOpResult}. StopDBInstance is not called.
 * 3. Read tags from the describe response `TagList`; skip when {@link matchTag} returns false.
 * 4. If status is `available`, call StopDB* and wait until `stopped`.
 * 5. If already `stopped` without calling StopDB*, return {@link NoOpResult} (no Slack notification).
 * 6. When `SLACK_SECRET_NAME` is set, post to Slack only after StopDB* was invoked and the resource reached `stopped`. When it is unset, skip Slack.
 *
 * Tag matching uses RDS Describe APIs only; Resource Groups Tagging API is not used.
 *
 * @param input - `{ event, params }` from EventBridge InputTransformer (same shape required for direct Invoke).
 * @param context - Durable execution context for steps and waits.
 * @returns {@link StoppedResult} or {@link NoOpResult}.
 * @throws When the payload is invalid, the event is unsupported, a configured Slack secret is invalid, or stop did not reach `stopped`.
 */
export const processAutoStartPrevent = async (
  input: unknown,
  context: DurableContext,
): Promise<StoppedResult | NoOpResult> => {
  const { event, params } = normalizeInput(input);
  const { detail, 'detail-type': detailType } = event;

  const slackSecretName = StrictEnvResolver.resolve('SLACK_SECRET_NAME', StrictEnvType.String, {
    trim: true,
    default: '',
  });
  // Requires AWS Parameters and Secrets Extension (ParamsAndSecrets layer) and
  // AWS_SESSION_TOKEN from the Lambda runtime (aws-lambda-secret-fetcher ^0.6+).
  // Fetched outside context.step: step results are persisted in the durable execution history,
  // so the token and channel must not be returned from a step. Re-fetching on replay is read-only.
  let slackSecret: SlackSecret | undefined;
  if (slackSecretName.length > 0) {
    const slackSecretValue = await secretFetcher.getSecretValue<SlackSecret>(slackSecretName, {
      format: 'json',
    });
    if (!isSlackSecret(slackSecretValue)) {
      throw new Error('Slack secret must be JSON with non-empty token and channel.');
    }
    slackSecret = slackSecretValue;
  }

  const kind = resolveResourceKind(detailType, detail);

  // Initial delay before the first describe (allows RDS to report a stable status).
  await context.wait('initial-delay', { minutes: 1 });

  // Wait until the status is available, stopped, or unstoppable, or the instance is a cluster member.
  const firstDescribe = await context.waitForCondition<WaitState>(
    'wait-until-stable',
    async (_state, _ctx) => describeResource(kind, detail.SourceIdentifier),
    {
      initialState: {
        status: 'starting',
        identifier: detail.SourceIdentifier,
      },
      waitStrategy: waitStrategyUntilStable,
    },
  );

  // Aurora and Multi-AZ DB cluster members cannot be stopped alone. The cluster event stops the cluster.
  if (isClusterMember(firstDescribe)) {
    return clusterMemberNoOp(firstDescribe.status);
  }

  // Skip when TagList is missing or does not match tagKey / tagValues.
  if (!matchTag(params, firstDescribe.tags)) {
    return tagMismatchNoOp(firstDescribe.status);
  }

  // Already stopped without calling StopDB* (e.g. stopped by another process) — no Slack notification.
  const afterTagMatch = decideAfterTagMatch(firstDescribe);
  if (afterTagMatch.kind === 'no-op') {
    return afterTagMatch.result;
  }
  if (afterTagMatch.kind === 'error') {
    throw new Error(afterTagMatch.message);
  }

  // Available: invoke StopDB* and wait until stopped.
  await context.step(STOP_STEP_NAMES[kind], async () => {
    await stopResource(kind, detail.SourceIdentifier);
  });

  // waitStrategyUntilStopped ends only on `stopped` and throws on `available` or an unstoppable status.
  // Tags are dropped here so they are not persisted again on every check.
  const stopped = await context.waitForCondition<WaitState>(
    'wait-until-stopped',
    async (_state, _ctx) => {
      const { status, identifier } = await describeResource(kind, detail.SourceIdentifier);
      return { status, identifier };
    },
    {
      initialState: {
        status: firstDescribe.status,
        identifier: firstDescribe.identifier,
      },
      waitStrategy: waitStrategyUntilStopped,
    },
  );

  const { region, account } = parseRdsSourceArn(detail.SourceArn);

  if (slackSecret !== undefined) {
    const channel = slackSecret.channel;
    const client = new WebClient(slackSecret.token, {
      timeout: SLACK_REQUEST_TIMEOUT_MS,
      retryConfig: { retries: SLACK_RETRIES },
    });
    // Return nothing so the Slack API response is not persisted in the durable execution history.
    await context.step('post-slack-messages', async () => {
      await client.chat.postMessage(
        buildSlackStopNotification({
          channel,
          sourceType: detail.SourceType,
          sourceIdentifier: detail.SourceIdentifier,
          account,
          region,
        }),
      );
    });
  }

  return buildStoppedResult({
    finalStatus: stopped.status,
    account,
    region,
    identifier: detail.SourceIdentifier,
  });
};

/**
 * Returns the RDS source identifier from the input, or undefined when the input is invalid.
 *
 * @param input - Raw handler input.
 * @returns DB instance or cluster identifier when available.
 */
const sourceIdentifierOf = (input: unknown): string | undefined => {
  try {
    return normalizeInput(input).event.detail.SourceIdentifier;
  } catch {
    return undefined;
  }
};

/**
 * Runs {@link processAutoStartPrevent} and logs {@link AUTO_START_PREVENT_FAILED_LOG_TERM} before rethrowing,
 * because a failed durable execution does not raise the Lambda `Errors` metric.
 *
 * @param input - `{ event, params }` from EventBridge InputTransformer.
 * @param context - Durable execution context for steps and waits.
 * @returns {@link StoppedResult} or {@link NoOpResult}.
 * @throws The error from {@link processAutoStartPrevent}.
 */
const processAutoStartPreventWithFailureLog = async (
  input: unknown,
  context: DurableContext,
): Promise<StoppedResult | NoOpResult> => {
  try {
    return await processAutoStartPrevent(input, context);
  } catch (error) {
    console.error(AUTO_START_PREVENT_FAILED_LOG_TERM, {
      identifier: sourceIdentifierOf(input),
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
};

/** Lambda entry point: {@link processAutoStartPrevent} wrapped with the failure log and durable execution. */
export const handler = withDurableExecution(processAutoStartPreventWithFailureLog);
