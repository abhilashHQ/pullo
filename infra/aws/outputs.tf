output "control_instance_id" {
  value = aws_instance.control.id
}

output "control_private_ip" {
  value = aws_instance.control.private_ip
}

output "subnet_ids" {
  value = aws_subnet.public[*].id
}

output "hosts_security_group_id" {
  value = aws_security_group.hosts.id
}

output "ecr_urls" {
  value = { for k, r in aws_ecr_repository.images : k => r.repository_url }
}
