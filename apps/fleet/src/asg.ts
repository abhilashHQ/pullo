import {
  type AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
  SetDesiredCapacityCommand,
  TerminateInstanceInAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';

export type Instance = { instanceId: string; lifecycleState: string };

export interface Asg {
  describe(): Promise<{ desired: number; instances: Instance[] }>;
  setDesired(desired: number): Promise<void>;
  terminate(instanceId: string): Promise<void>;
}

export function autoScalingGroup(client: Pick<AutoScalingClient, 'send'>, name: string): Asg {
  return {
    async describe() {
      const result = await client.send(
        new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [name] }),
      );
      const group = result.AutoScalingGroups?.[0];
      if (group?.DesiredCapacity == null) throw new Error(`Missing Auto Scaling group: ${name}`);
      const instances = (group.Instances ?? []).map(({ InstanceId, LifecycleState }) => {
        if (!InstanceId || !LifecycleState) throw new Error(`Incomplete instance in ${name}`);
        return { instanceId: InstanceId, lifecycleState: LifecycleState };
      });
      return { desired: group.DesiredCapacity, instances };
    },
    async setDesired(desired) {
      await client.send(
        new SetDesiredCapacityCommand({
          AutoScalingGroupName: name,
          DesiredCapacity: desired,
          HonorCooldown: false,
        }),
      );
    },
    async terminate(instanceId) {
      await client.send(
        new TerminateInstanceInAutoScalingGroupCommand({
          InstanceId: instanceId,
          ShouldDecrementDesiredCapacity: true,
        }),
      );
    },
  };
}
