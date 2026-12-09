import { ArnFormat, Duration, RemovalPolicy, Stack, Token } from 'aws-cdk-lib';
import { EventField, Rule, RuleTargetInput } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import { Effect, ManagedPolicy, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  ApplicationLogLevel,
  Architecture,
  LoggingFormat,
  ParamsAndSecretsLayerVersion,
  ParamsAndSecretsLogLevel,
  ParamsAndSecretsVersions,
  SystemLogLevel,
} from 'aws-cdk-lib/aws-lambda';
import { FilterPattern, LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { type ITopic } from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { LambdaFailureDetector } from 'lambda-failure-detector';
import { LambdaSaturationDetector } from 'lambda-saturation-detector';
import { AutoStartPreventFunction } from './funcs/auto-start-prevent-function';
import {
  AUTO_START_PREVENT_FAILED_LOG_TERM,
  DB_CLUSTER_AUTO_START_EVENT,
  DB_INSTANCE_AUTO_START_EVENT,
  RDS_EVENT_SOURCE,
} from './settings/consts';

/** EventBridge retries when delivering an auto-start event to the Lambda alias. */
const EVENT_TARGET_RETRY_ATTEMPTS = 2;

/**
 * Invocation timeout. Durable waits suspend the invocation, so this covers the API calls between waits.
 */
const AUTO_START_PREVENT_FUNCTION_TIMEOUT = Duration.minutes(3);

/** p95 Duration alarm fires at this fraction of {@link AUTO_START_PREVENT_FUNCTION_TIMEOUT}. */
const DURATION_P95_TIMEOUT_RATIO = 0.8;

/** p99 Duration alarm fires at this fraction of {@link AUTO_START_PREVENT_FUNCTION_TIMEOUT}. */
const DURATION_P99_TIMEOUT_RATIO = 0.9;

/** Log metric for a failed durable execution. */
const AUTO_START_PREVENT_FAILED_FILTER = Object.freeze({
  id: 'AutoStartPreventFailed',
  filterPattern: FilterPattern.literal(`"${AUTO_START_PREVENT_FAILED_LOG_TERM}"`),
  metricNamespace: 'RDSDatabaseAutoStartPreventer',
  metricName: 'AutoStartPreventFailed',
} as const);

/** Log-based failures watched when failure detection is enabled. */
const AUTO_START_PREVENT_LOG_FILTERS = Object.freeze([
  AUTO_START_PREVENT_FAILED_FILTER,
] as const);

/**
 * Tag-based criteria evaluated in the Lambda handler (not on the EventBridge rule).
 * Resources whose tag value for {@link TargetResource.tagKey} is not in
 * {@link TargetResource.tagValues} are skipped without calling StopDB*.
 */
export interface TargetResource {
  /** Tag key to match (e.g. "Environment", "AutoStartPrevent"). */
  readonly tagKey: string;
  /** Tag values that indicate the resource should be protected (e.g. ["production"]). */
  readonly tagValues: string[];
}

/**
 * External secrets for notifications (e.g. Slack).
 * Omit {@link Secrets.slackSecretName} to skip Slack notifications.
 */
export interface Secrets {
  /**
   * Name of the Secrets Manager secret containing Slack token and channel.
   * When omitted, the handler stops matching RDS resources and does not post to Slack.
   */
  readonly slackSecretName?: string;
}

/**
 * Opt-in CloudWatch failure detection for the auto-start prevent Lambda.
 *
 * When `enabled` is true, creates alarms on the Lambda `Errors` and `Throttles` metrics and on
 * failed executions logged by the handler (custom metric `RDSDatabaseAutoStartPreventer` / `AutoStartPreventFailed`).
 * No SNS topic is created; alarms notify `alarmTopic` only when it is set.
 */
export interface AutoStartPreventFailureDetectionProps {
  /**
   * When true, creates failure detection alarms and log-based metrics.
   *
   * @default false when omitted
   */
  readonly enabled?: boolean;
  /**
   * SNS topic for alarm notifications.
   *
   * When omitted, alarms are created without SNS actions.
   */
  readonly alarmTopic?: ITopic;
}

/**
 * Opt-in CloudWatch saturation detection for the auto-start prevent Lambda.
 *
 * When `enabled` is true, creates alarms when p95 and p99 Duration near the function timeout.
 * No SNS topic is created; alarms notify `alarmTopic` only when it is set.
 */
export interface AutoStartPreventSaturationDetectionProps {
  /**
   * When true, creates saturation detection alarms.
   *
   * @default false when omitted
   */
  readonly enabled?: boolean;
  /**
   * SNS topic for alarm notifications.
   *
   * When omitted, alarms are created without SNS actions.
   */
  readonly alarmTopic?: ITopic;
}

/**
 * Props for the RDS database auto-start preventer construct.
 */
export interface RDSDatabaseAutoStartPreventerProps {
  /** Tag-based target resource criteria for RDS instances/clusters to protect. */
  readonly targetResource: TargetResource;
  /** Whether the EventBridge rules are enabled. Defaults to true if omitted. */
  readonly enableRule?: boolean;
  /** Secrets used for notifications (e.g. Slack). */
  readonly secrets: Secrets;
  /**
   * CloudWatch failure detection for the Lambda.
   *
   * @default no alarms
   */
  readonly failureDetection?: AutoStartPreventFailureDetectionProps;
  /**
   * CloudWatch saturation detection for the Lambda.
   *
   * @default no alarms
   */
  readonly saturationDetection?: AutoStartPreventSaturationDetectionProps;
}

/**
 * Returns true when a concrete string is empty or whitespace-only.
 * Unresolved CDK tokens are treated as present because their value is unknown at synthesis.
 *
 * @param value - Prop string to check.
 * @returns Whether the value is blank.
 */
const isBlankText = (value: string): boolean =>
  !Token.isUnresolved(value) && value.trim().length === 0;

/**
 * Rejects empty tag filters and Slack secret names before resources are created.
 *
 * @param props - Construct props to validate.
 * @throws When tagKey or a tag value is blank, tagValues is empty, or slackSecretName is present but blank.
 */
const validateProps = (props: RDSDatabaseAutoStartPreventerProps): void => {
  if (isBlankText(props.targetResource.tagKey)) {
    throw new Error('targetResource.tagKey must be a non-empty string.');
  }
  if (props.targetResource.tagValues.length === 0) {
    throw new Error('targetResource.tagValues must contain at least one value.');
  }
  for (const value of props.targetResource.tagValues) {
    if (isBlankText(value)) {
      throw new Error('targetResource.tagValues must not contain empty strings.');
    }
  }
  const slackSecretName = props.secrets.slackSecretName;
  if (slackSecretName !== undefined && isBlankText(slackSecretName)) {
    throw new Error('secrets.slackSecretName must be a non-empty string.');
  }
};

/**
 * Deploys EventBridge rules and a Durable Lambda to stop matching RDS resources
 * after auto-start events (RDS-EVENT-0154 / RDS-EVENT-0153).
 *
 * EventBridge rules match all auto-start events; tag filtering runs in the handler
 * using `TagList` from `rds:DescribeDBInstances` / `rds:DescribeDBClusters`.
 * IAM grants account/region-scoped describe on `db` / `cluster` ARNs, and stop only
 * when `aws:ResourceTag` matches {@link TargetResource} (no Resource Groups Tagging API).
 * CloudWatch failure alarms are created only when
 * {@link RDSDatabaseAutoStartPreventerProps.failureDetection} is enabled.
 * Duration saturation alarms are created only when
 * {@link RDSDatabaseAutoStartPreventerProps.saturationDetection} is enabled.
 */
export class RDSDatabaseAutoStartPreventer extends Construct {

  /**
   * Creates the Durable Lambda, EventBridge rules, IAM policies, and optional failure and saturation alarms.
   *
   * The Lambda receives `{ event, params }` where `params` carries `tagKey` and `tagValues`
   * from {@link RDSDatabaseAutoStartPreventerProps.targetResource}. Tag filters are passed
   * only via that payload (not via `TAG_KEY` / `TAG_VALUES` environment variables).
   *
   * @param scope - Parent construct.
   * @param id - Construct id.
   * @param props - Target resource (tag key/values), enable rule flag, secrets, and optional detection.
   * @throws When tagKey or a tag value is blank, tagValues is empty, or slackSecretName is present but blank.
   */
  constructor(scope: Construct, id: string, props: RDSDatabaseAutoStartPreventerProps) {
    super(scope, id);
    validateProps(props);

    const slackSecretName = props.secrets.slackSecretName;
    const slackSecret = slackSecretName === undefined
      ? undefined
      : Secret.fromSecretNameV2(this, 'SlackSecret', slackSecretName);

    const autoStartPreventFunctionLogGroup = new LogGroup(this, 'AutoStartPreventFunctionLogGroup', {
      retention: RetentionDays.THREE_MONTHS,
      // Delete on failed create/rollback; retain after successful create (stack delete/replace).
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // Durable Lambda that waits for the auto-started resource to settle, stops it when tags match,
    // and posts to Slack after the stop when a Slack secret is configured.
    // Durable Execution requires Node.js 22+.
    const autoStartPreventFunction = new AutoStartPreventFunction(this, 'AutoStartPreventFunction', {
      description: 'A function to prevent the RDS Database or Cluster from starting automatically.',
      architecture: Architecture.ARM_64,
      timeout: AUTO_START_PREVENT_FUNCTION_TIMEOUT,
      memorySize: 512,
      retryAttempts: 2,
      durableConfig: {
        executionTimeout: Duration.hours(2),
        retentionPeriod: Duration.days(1),
      },
      environment: slackSecret === undefined
        ? undefined
        : {
          SLACK_SECRET_NAME: slackSecret.secretName,
        },
      // Required by aws-lambda-secret-fetcher (^0.6+) when Slack is configured.
      paramsAndSecrets: slackSecret === undefined
        ? undefined
        : ParamsAndSecretsLayerVersion.fromVersion(ParamsAndSecretsVersions.V1_0_103, {
          cacheSize: 500,
          logLevel: ParamsAndSecretsLogLevel.INFO,
        }),
      role: new Role(this, 'AutoStartPreventFunctionRole', {
        description: 'A role to control the RDS Database or Cluster.',
        assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
        managedPolicies: [
          ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
          ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicDurableExecutionRolePolicy'),
        ],
      }),
      logGroup: autoStartPreventFunctionLogGroup,
      loggingFormat: LoggingFormat.JSON,
      systemLogLevelV2: SystemLogLevel.INFO,
      applicationLogLevelV2: ApplicationLogLevel.INFO,
    });
    const rdsDbAndClusterArns = [
      Stack.of(this).formatArn({
        service: 'rds',
        resource: 'db',
        resourceName: '*',
        arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      }),
      Stack.of(this).formatArn({
        service: 'rds',
        resource: 'cluster',
        resourceName: '*',
        arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      }),
    ];
    // Describe stays without ResourceTag so TagList can be read for non-matching resources.
    autoStartPreventFunction.addToRolePolicy(new PolicyStatement({
      sid: 'RdsDescribeForTagFilter',
      effect: Effect.ALLOW,
      actions: [
        'rds:DescribeDBInstances',
        'rds:DescribeDBClusters',
      ],
      resources: rdsDbAndClusterArns,
    }));
    // Stop is limited to db/cluster ARNs whose tag matches targetResource.
    autoStartPreventFunction.addToRolePolicy(new PolicyStatement({
      sid: 'RdsStopTaggedTargets',
      effect: Effect.ALLOW,
      actions: [
        'rds:StopDBInstance',
        'rds:StopDBCluster',
      ],
      resources: rdsDbAndClusterArns,
      conditions: {
        StringEquals: {
          [`aws:ResourceTag/${props.targetResource.tagKey}`]: props.targetResource.tagValues,
        },
      },
    }));
    if (slackSecret !== undefined) {
      slackSecret.grantRead(autoStartPreventFunction);
    }

    if (props.failureDetection?.enabled === true) {
      new LambdaFailureDetector(this, 'FailureDetection', {
        topic: props.failureDetection.alarmTopic,
        lambdaFunction: autoStartPreventFunction,
        logGroup: autoStartPreventFunctionLogGroup,
        logFailureFilters: [...AUTO_START_PREVENT_LOG_FILTERS],
      });
    }
    if (props.saturationDetection?.enabled === true) {
      new LambdaSaturationDetector(this, 'SaturationDetection', {
        alarmTopic: props.saturationDetection.alarmTopic,
        lambdaFunction: autoStartPreventFunction,
        durationNearTimeout: {
          timeout: AUTO_START_PREVENT_FUNCTION_TIMEOUT,
          p95Ratio: DURATION_P95_TIMEOUT_RATIO,
          p99Ratio: DURATION_P99_TIMEOUT_RATIO,
        },
      });
    }

    // See: https://docs.aws.amazon.com/lambda/latest/dg/durable-getting-started-iac.html
    const autoStartPreventFunctionAlias = autoStartPreventFunction.addAlias('live');

    const enableRule = props.enableRule !== false;

    // Pass the EventBridge event and tag filter params to the Lambda target input.
    const lambdaInput = RuleTargetInput.fromObject({
      event: EventField.fromPath('$'),
      params: {
        tagKey: props.targetResource.tagKey,
        tagValues: props.targetResource.tagValues,
      },
    });

    // EventBridge rule for DB instance auto-start events (RDS-EVENT-0154).
    new Rule(this, 'DBInstanceEvent', {
      description: 'Catches RDS DB instance auto-start events (RDS-EVENT-0154).',
      enabled: enableRule,
      eventPattern: {
        source: [RDS_EVENT_SOURCE],
        detailType: [DB_INSTANCE_AUTO_START_EVENT.detailType],
        detail: {
          EventID: [DB_INSTANCE_AUTO_START_EVENT.eventId],
        },
      },
      targets: [
        new LambdaFunction(autoStartPreventFunctionAlias, {
          retryAttempts: EVENT_TARGET_RETRY_ATTEMPTS,
          event: lambdaInput,
        }),
      ],
    });

    // EventBridge rule for DB cluster auto-start events (RDS-EVENT-0153).
    new Rule(this, 'DBClusterEvent', {
      description: 'Catches RDS DB cluster auto-start events (RDS-EVENT-0153).',
      enabled: enableRule,
      eventPattern: {
        source: [RDS_EVENT_SOURCE],
        detailType: [DB_CLUSTER_AUTO_START_EVENT.detailType],
        detail: {
          EventID: [DB_CLUSTER_AUTO_START_EVENT.eventId],
        },
      },
      targets: [
        new LambdaFunction(autoStartPreventFunctionAlias, {
          retryAttempts: EVENT_TARGET_RETRY_ATTEMPTS,
          event: lambdaInput,
        }),
      ],
    });
  }
}
