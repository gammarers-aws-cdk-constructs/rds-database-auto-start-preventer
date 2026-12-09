import {
  buildSlackStopNotification,
  buildStoppedResult,
  clusterMemberNoOp,
  decideAfterTagMatch,
  isAutoStartPreventInput,
  isClusterMember,
  isDbClusterAutoStart,
  isDbInstanceAutoStart,
  isSlackSecret,
  matchTag,
  normalizeInput,
  parseRdsSourceArn,
  RdsAutoStartDetail,
  resolveResourceKind,
  shouldWaitForStatus,
  tagMismatchNoOp,
  UNSTOPPABLE_STATUSES,
  waitStrategyUntilStable,
  waitStrategyUntilStopped,
} from '../src/funcs/core/auto-start-prevent.predicates';

describe('auto-start-prevent.predicates', () => {
  describe('isSlackSecret', () => {
    it.each([
      [{ token: 'xoxb-1', channel: 'C123' }, true],
      [{ token: '', channel: 'C123' }, false],
      [{ token: 'xoxb-1', channel: '' }, false],
      [{ token: 'xoxb-1' }, false],
      [{ channel: 'C123' }, false],
      ['{"token":"xoxb-1","channel":"C123"}', false],
      [null, false],
      [undefined, false],
      [42, false],
    ])('returns %s for %j', (value, expected) => {
      expect(isSlackSecret(value)).toBe(expected);
    });
  });

  describe('normalizeInput / isAutoStartPreventInput', () => {
    const validInput = {
      event: {
        'detail-type': 'RDS DB Instance Event' as const,
        'source': 'aws.rds' as const,
        'detail': {
          EventID: 'RDS-EVENT-0154' as const,
          SourceType: 'DB_INSTANCE' as const,
          SourceArn: 'arn:aws:rds:ap-northeast-1:123456789012:db:demo',
          SourceIdentifier: 'demo',
        },
      },
      params: { tagKey: 'AutoStartPrevent', tagValues: ['YES'] },
    };

    it('accepts { event, params }', () => {
      expect(isAutoStartPreventInput(validInput)).toBe(true);
      expect(normalizeInput(validInput)).toEqual(validInput);
    });

    it.each([
      [null],
      [undefined],
      ['raw'],
      [{ event: validInput.event }],
      [{ params: validInput.params }],
      [{ event: null, params: validInput.params }],
      [{ event: validInput.event, params: null }],
      [validInput.event],
    ])('rejects %j', (input) => {
      expect(isAutoStartPreventInput(input)).toBe(false);
      expect(() => normalizeInput(input)).toThrow('Invalid input: expected { event, params }.');
    });
  });

  describe('matchTag', () => {
    const params = { tagKey: 'AutoStartPrevent', tagValues: ['YES', 'TRUE'] };

    it.each([
      [[{ Key: 'AutoStartPrevent', Value: 'YES' }], true],
      [[{ Key: 'AutoStartPrevent', Value: 'TRUE' }], true],
      [[{ Key: 'AutoStartPrevent', Value: 'NO' }], false],
      [[{ Key: 'Other', Value: 'YES' }], false],
      [[{ Key: 'AutoStartPrevent' }], false],
      [[], false],
      [undefined, false],
    ])('matchTag(%j) => %s', (tags, expected) => {
      expect(matchTag(params, tags)).toBe(expected);
    });
  });

  describe('isDbInstanceAutoStart / isDbClusterAutoStart', () => {
    const instanceDetail: RdsAutoStartDetail = {
      EventID: 'RDS-EVENT-0154',
      SourceType: 'DB_INSTANCE',
      SourceArn: 'arn:aws:rds:us-east-1:111122223333:db:i1',
      SourceIdentifier: 'i1',
    };
    const clusterDetail: RdsAutoStartDetail = {
      EventID: 'RDS-EVENT-0153',
      SourceType: 'CLUSTER',
      SourceArn: 'arn:aws:rds:us-east-1:111122223333:cluster:c1',
      SourceIdentifier: 'c1',
    };

    it('detects supported instance auto-start', () => {
      expect(isDbInstanceAutoStart('RDS DB Instance Event', instanceDetail)).toBe(true);
      expect(isDbClusterAutoStart('RDS DB Instance Event', instanceDetail)).toBe(false);
    });

    it('detects supported cluster auto-start', () => {
      expect(isDbClusterAutoStart('RDS DB Cluster Event', clusterDetail)).toBe(true);
      expect(isDbInstanceAutoStart('RDS DB Cluster Event', clusterDetail)).toBe(false);
    });

    it('rejects mismatched event id / source type', () => {
      expect(
        isDbInstanceAutoStart('RDS DB Instance Event', {
          ...instanceDetail,
          EventID: 'RDS-EVENT-0153',
        }),
      ).toBe(false);
      expect(
        isDbClusterAutoStart('RDS DB Cluster Event', {
          ...clusterDetail,
          SourceType: 'DB_INSTANCE',
        }),
      ).toBe(false);
    });
  });

  describe('resolveResourceKind', () => {
    const detail = (EventID: RdsAutoStartDetail['EventID'], SourceType: RdsAutoStartDetail['SourceType']): RdsAutoStartDetail => ({
      EventID,
      SourceType,
      SourceArn: 'arn:aws:rds:us-east-1:111122223333:db:r1',
      SourceIdentifier: 'r1',
    });

    it.each([
      ['RDS DB Instance Event', detail('RDS-EVENT-0154', 'DB_INSTANCE'), 'instance'],
      ['RDS DB Cluster Event', detail('RDS-EVENT-0153', 'CLUSTER'), 'cluster'],
    ] as const)('resolves %s to %s', (detailType, eventDetail, expected) => {
      expect(resolveResourceKind(detailType, eventDetail)).toBe(expected);
    });

    it.each([
      ['RDS DB Instance Event', detail('RDS-EVENT-0153', 'DB_INSTANCE')],
      ['RDS DB Instance Event', detail('RDS-EVENT-0154', 'CLUSTER')],
      ['RDS DB Cluster Event', detail('RDS-EVENT-0154', 'CLUSTER')],
      ['RDS DB Cluster Event', detail('RDS-EVENT-0153', 'DB_INSTANCE')],
    ] as const)('throws for unsupported %s %j', (detailType, eventDetail) => {
      expect(() => resolveResourceKind(detailType, eventDetail)).toThrow(
        `Unsupported event: detail-type=${detailType}, SourceType=${eventDetail.SourceType}, EventID=${eventDetail.EventID}`,
      );
    });
  });

  describe('isClusterMember / waitStrategyUntilStable', () => {
    it('stops waiting when the instance belongs to a cluster', () => {
      const state = {
        status: 'upgrading',
        identifier: 'db',
        dbClusterIdentifier: 'demo-cluster',
      };
      expect(isClusterMember(state)).toBe(true);
      expect(waitStrategyUntilStable(state)).toEqual({ shouldContinue: false });
    });

    it.each([undefined, ''])('keeps waiting when the cluster identifier is %j', (dbClusterIdentifier) => {
      const state = {
        status: 'upgrading',
        identifier: 'db',
        dbClusterIdentifier,
      };
      expect(isClusterMember(state)).toBe(false);
      expect(waitStrategyUntilStable(state)).toEqual({
        shouldContinue: true,
        delay: { minutes: 5 },
      });
    });
  });

  describe('shouldWaitForStatus / waitStrategyUntilStable', () => {
    const waitingStatuses = [
      'starting',
      'configuring-enhanced-monitoring',
      'backing-up',
      'modifying',
      'stopping',
      'upgrading',
      'rebooting',
      'maintenance',
      'storage-optimization',
      'configuring-log-exports',
      'renaming',
      'resetting-master-credentials',
    ];

    it('lists statuses that will not become available or stopped', () => {
      expect([...UNSTOPPABLE_STATUSES]).toEqual([
        'unknown',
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
      ]);
    });

    it.each(waitingStatuses)('keeps waiting for %s', (status) => {
      expect(shouldWaitForStatus(status)).toBe(true);
      expect(waitStrategyUntilStable({ status, identifier: 'db' })).toEqual({
        shouldContinue: true,
        delay: { minutes: 5 },
      });
    });

    it.each(['available', 'stopped', ...UNSTOPPABLE_STATUSES])(
      'stops waiting for %s',
      (status) => {
        expect(shouldWaitForStatus(status)).toBe(false);
        expect(waitStrategyUntilStable({ status, identifier: 'db' })).toEqual({
          shouldContinue: false,
        });
      },
    );
  });

  describe('waitStrategyUntilStopped', () => {
    it('stops when status is stopped', () => {
      expect(waitStrategyUntilStopped({ status: 'stopped', identifier: 'db' })).toEqual({
        shouldContinue: false,
      });
    });

    it.each([
      'stopping',
      'modifying',
      'starting',
      'upgrading',
      'rebooting',
      'maintenance',
      'storage-optimization',
      'configuring-log-exports',
      'renaming',
      'resetting-master-credentials',
    ])('continues while %s', (status) => {
      expect(waitStrategyUntilStopped({ status, identifier: 'db' })).toEqual({
        shouldContinue: true,
        delay: { minutes: 5 },
      });
    });

    it.each(['available', 'failed', 'unknown', 'storage-full', 'deleting'])('throws on unexpected %s', (status) => {
      expect(() => waitStrategyUntilStopped({ status, identifier: 'db' })).toThrow(
        `Unexpected status while waiting for stop: ${status}`,
      );
    });
  });

  describe('decideAfterTagMatch', () => {
    it('requests stop when available', () => {
      expect(decideAfterTagMatch({ status: 'available', identifier: 'db' })).toEqual({ kind: 'stop' });
    });

    it('returns already-stopped no-op', () => {
      expect(decideAfterTagMatch({ status: 'stopped', identifier: 'db' })).toEqual({
        kind: 'no-op',
        result: {
          action: 'no-op',
          reason: 'already stopped',
          status: 'stopped',
        },
      });
    });

    it.each(['available-read-replica', 'storage-full', 'unknown'])(
      'errors for unexpected %s',
      (status) => {
        expect(decideAfterTagMatch({ status, identifier: 'demo-db' })).toEqual({
          kind: 'error',
          message: `Cannot stop DB demo-db: status is ${status}, expected available or stopped.`,
        });
      },
    );
  });

  describe('tagMismatchNoOp / buildStoppedResult / parseRdsSourceArn', () => {
    it('builds tag mismatch no-op', () => {
      expect(tagMismatchNoOp('available')).toEqual({
        action: 'no-op',
        reason: 'tag not matched or not found',
        status: 'available',
      });
    });

    it('builds cluster member no-op', () => {
      expect(clusterMemberNoOp('available')).toEqual({
        action: 'no-op',
        reason: 'member of cluster',
        status: 'available',
      });
    });

    it('parses region and account from SourceArn', () => {
      expect(
        parseRdsSourceArn('arn:aws:rds:ap-northeast-1:123456789012:db:demo'),
      ).toEqual({
        region: 'ap-northeast-1',
        account: '123456789012',
      });
    });

    it('returns empty segments for short ARN', () => {
      expect(parseRdsSourceArn('arn:aws:rds')).toEqual({ region: '', account: '' });
    });

    it('builds stopped result', () => {
      expect(
        buildStoppedResult({
          finalStatus: 'stopped',
          account: '123456789012',
          region: 'us-east-1',
          identifier: 'demo',
        }),
      ).toEqual({
        action: 'stopped',
        finalStatus: 'stopped',
        account: '123456789012',
        region: 'us-east-1',
        identifier: 'demo',
      });
    });
  });

  describe('buildSlackStopNotification', () => {
    it('includes channel, pretext, and identity fields', () => {
      const payload = buildSlackStopNotification({
        channel: 'C01234',
        sourceType: 'DB_INSTANCE',
        sourceIdentifier: 'demo-db',
        account: '123456789012',
        region: 'ap-northeast-1',
      });

      expect(payload.channel).toBe('C01234');
      expect(payload.attachments).toHaveLength(1);
      expect(payload.attachments[0].pretext).toContain('DB_INSTANCE');
      expect(payload.attachments[0].pretext).toContain('demo-db');
      expect(payload.attachments[0].fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: 'Account', value: '123456789012' }),
          expect.objectContaining({ title: 'Region', value: 'ap-northeast-1' }),
          expect.objectContaining({ title: 'Type', value: 'DB_INSTANCE' }),
          expect.objectContaining({ title: 'Identifier', value: 'demo-db' }),
        ]),
      );
    });
  });
});
