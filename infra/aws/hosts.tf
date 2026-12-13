variable "host_ami_id" {
  description = "Baked by infra/aws/host/bake.sh. The group isn't created until it is set."
  type        = string
  default     = null
}

variable "host_max" {
  type    = number
  default = 3
}

resource "aws_launch_template" "host" {
  count                  = var.host_ami_id == null ? 0 : 1
  name                   = "pullo-host"
  image_id               = var.host_ami_id
  vpc_security_group_ids = [aws_security_group.hosts.id]
  user_data              = base64encode(file("${path.module}/host/boot.sh"))
  update_default_version = true

  iam_instance_profile {
    name = aws_iam_instance_profile.host.name
  }

  # Hop limit 1: containers behind Docker's bridge can't reach instance metadata, so a sandbox
  # can't borrow the host's AWS credentials. The worker runs with host networking and still can.
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_type           = "gp3"
      volume_size           = 30
      encrypted             = true
      delete_on_termination = true
    }
  }

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "pullo-host", project = "pullo" }
  }
}

resource "aws_autoscaling_group" "hosts" {
  count                 = var.host_ami_id == null ? 0 : 1
  name                  = "pullo-hosts"
  min_size              = 0
  max_size              = var.host_max
  desired_capacity      = 0
  vpc_zone_identifier   = aws_subnet.public[*].id
  protect_from_scale_in = true
  health_check_type     = "EC2"
  capacity_rebalance    = false

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 0
      spot_allocation_strategy                 = "price-capacity-optimized"
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.host[0].id
        version            = "$Latest"
      }
      dynamic "override" {
        for_each = ["c7i.large", "c7a.large", "c6i.large", "m7i.large"]
        content {
          instance_type = override.value
        }
      }
    }
  }

  tag {
    key                 = "project"
    value               = "pullo"
    propagate_at_launch = true
  }

  # The fleet controller owns the desired capacity.
  lifecycle {
    ignore_changes = [desired_capacity]
  }
}

output "host_group_name" {
  value = try(aws_autoscaling_group.hosts[0].name, null)
}
