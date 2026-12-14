import {
  DescribeAutoScalingGroupsCommand,
  SetDesiredCapacityCommand,
  TerminateInstanceInAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import { expect, it, vi } from 'vitest';
import { autoScalingGroup } from '../src/asg.ts';

it('describes the named group, scales out and directly terminates a protected host', async () => {
  const send = vi.fn().mockResolvedValueOnce({
    AutoScalingGroups: [
      {
        DesiredCapacity: 2,
        Instances: [{ InstanceId: 'i-a', LifecycleState: 'InService', ProtectedFromScaleIn: true }],
      },
    ],
  });
  const group = autoScalingGroup({ send }, 'sandboxes');
  expect(await group.describe()).toEqual({
    desired: 2,
    instances: [{ instanceId: 'i-a', lifecycleState: 'InService' }],
  });
  await group.setDesired(3);
  await group.terminate('i-a');
  expect(send).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenNthCalledWith(1, expect.any(DescribeAutoScalingGroupsCommand));
  expect(send).toHaveBeenNthCalledWith(2, expect.any(SetDesiredCapacityCommand));
  expect(send).toHaveBeenNthCalledWith(3, expect.any(TerminateInstanceInAutoScalingGroupCommand));
  expect(send.mock.calls).toMatchObject([
    [{ input: { AutoScalingGroupNames: ['sandboxes'] } }],
    [{ input: { AutoScalingGroupName: 'sandboxes', DesiredCapacity: 3, HonorCooldown: false } }],
    [{ input: { InstanceId: 'i-a', ShouldDecrementDesiredCapacity: true } }],
  ]);
});

it('rejects a missing group instead of treating it as empty', async () => {
  const send = vi.fn().mockResolvedValue({ AutoScalingGroups: [] });
  await expect(autoScalingGroup({ send }, 'missing').describe()).rejects.toThrow('missing');
});
