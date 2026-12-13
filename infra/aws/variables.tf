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
