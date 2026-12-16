# AWS identifiers here (ECR repos, IAM roles and policies, SSM paths under /pullo/, the ASG,
# launch template, security groups, tags) keep the project's original name on purpose: renaming
# them makes Terraform replace live resources and drops the ECR images.

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "budget_email" {
  description = "Where the monthly budget alerts go."
  type        = string
}

variable "budget_usd" {
  type    = number
  default = 25
}

variable "control_instance_type" {
  type    = string
  default = "t4g.medium"
}
