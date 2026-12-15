data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

# Shell access is SSM Session Manager: no SSH keys, no open port 22. Two roles: the control box
# writes the fleet's config to Parameter Store and drives the Auto Scaling group; hosts can only
# read that config.
resource "aws_iam_role" "instance" {
  name               = "pullo-instance"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy_attachment" "ecr_read" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}

resource "aws_iam_instance_profile" "instance" {
  name = "pullo-instance"
  role = aws_iam_role.instance.name
}

data "aws_caller_identity" "current" {}

locals {
  params_arn = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter/pullo/*"
}

resource "aws_iam_role_policy" "control" {
  name = "pullo-control"
  role = aws_iam_role.instance.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:PutParameter"]
        Resource = local.params_arn
      },
      {
        Effect   = "Allow"
        Action   = ["autoscaling:DescribeAutoScalingGroups"]
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "autoscaling:SetDesiredCapacity",
          "autoscaling:TerminateInstanceInAutoScalingGroup",
          "autoscaling:SetInstanceProtection",
        ]
        Resource = "*"
        Condition = {
          StringEquals = { "autoscaling:ResourceTag/project" = "pullo" }
        }
      },
      # The box builds the api and fleet images (arm64, native) and the worker image (amd64, under
      # emulation) itself, so the laptop needs no Docker for them.
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload",
          "ecr:PutImage",
        ]
        Resource = [for k in ["pullo-api", "pullo-worker", "pullo-fleet"] : aws_ecr_repository.images[k].arn]
      },
    ]
  })
}

resource "aws_iam_role" "host" {
  name               = "pullo-host"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "host_ssm" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy_attachment" "host_ecr_read" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}

resource "aws_iam_role_policy" "host_params" {
  name = "pullo-host-params"
  role = aws_iam_role.host.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["ssm:GetParameter", "ssm:GetParameters"]
      Resource = local.params_arn
    }]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = "pullo-host"
  role = aws_iam_role.host.name
}
