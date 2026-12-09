import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Topic } from 'aws-cdk-lib/aws-sns';
import {
  RDSDatabaseAutoStartPreventer,
  RDSDatabaseAutoStartPreventerProps,
} from '../src';

describe('Failure detection', () => {
  const baseProps = {
    secrets: {},
    targetResource: {
      tagKey: 'AutoRunningStop',
      tagValues: ['YES'],
    },
  } satisfies RDSDatabaseAutoStartPreventerProps;

  it('notifies the given topic from every alarm', () => {
    const stack = new Stack(new App(), 'TestStack');
    const alarmTopic = new Topic(stack, 'AlarmTopic');
    new RDSDatabaseAutoStartPreventer(stack, 'RDSDatabaseAutoStartPreventer', {
      ...baseProps,
      failureDetection: { enabled: true, alarmTopic },
    });
    const template = Template.fromStack(stack);
    const [topicLogicalId] = Object.keys(template.findResources('AWS::SNS::Topic'));

    template.resourceCountIs('AWS::SNS::Topic', 1);
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
    expect(alarms).toHaveLength(3);
    for (const alarm of alarms) {
      expect(alarm.Properties.AlarmActions).toEqual([{ Ref: topicLogicalId }]);
    }
  });
});

describe('Saturation detection', () => {
  const baseProps = {
    secrets: {},
    targetResource: {
      tagKey: 'AutoRunningStop',
      tagValues: ['YES'],
    },
  } satisfies RDSDatabaseAutoStartPreventerProps;

  it('notifies the given topic from every alarm', () => {
    const stack = new Stack(new App(), 'TestStack');
    const alarmTopic = new Topic(stack, 'AlarmTopic');
    new RDSDatabaseAutoStartPreventer(stack, 'RDSDatabaseAutoStartPreventer', {
      ...baseProps,
      saturationDetection: { enabled: true, alarmTopic },
    });
    const template = Template.fromStack(stack);
    const [topicLogicalId] = Object.keys(template.findResources('AWS::SNS::Topic'));

    template.resourceCountIs('AWS::SNS::Topic', 1);
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
    expect(alarms).toHaveLength(2);
    for (const alarm of alarms) {
      expect(alarm.Properties.AlarmActions).toEqual([{ Ref: topicLogicalId }]);
    }
  });
});
