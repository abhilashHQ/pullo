# Spot interruption drill: sends one running host the real two-minute interruption notice, then
# terminates it. Run with `aws fis start-experiment --experiment-template-id <spot_drill_id>`.
resource "aws_iam_role" "fis" {
  name = "pullo-fis"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "fis.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "fis_ec2" {
  role       = aws_iam_role.fis.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSFaultInjectionSimulatorEC2Access"
}

resource "aws_fis_experiment_template" "spot_drill" {
  description = "Interrupt one pullo host"
  role_arn    = aws_iam_role.fis.arn

  stop_condition {
    source = "none"
  }

  action {
    name      = "interrupt"
    action_id = "aws:ec2:send-spot-instance-interruptions"
    parameter {
      key   = "durationBeforeInterruption"
      value = "PT2M"
    }
    target {
      key   = "SpotInstances"
      value = "one-host"
    }
  }

  target {
    name           = "one-host"
    resource_type  = "aws:ec2:spot-instance"
    selection_mode = "COUNT(1)"
    resource_tag {
      key   = "aws:autoscaling:groupName"
      value = "pullo-hosts"
    }
    filter {
      path   = "State.Name"
      values = ["running"]
    }
  }

  tags = { Name = "pullo-spot-drill" }
}

output "spot_drill_id" {
  value = aws_fis_experiment_template.spot_drill.id
}
