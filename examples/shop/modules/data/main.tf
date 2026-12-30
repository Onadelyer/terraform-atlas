variable "env" {}
variable "vpc_id" {}
variable "subnet_ids" {}
variable "app_sg_id" {}
variable "db_password" {}

resource "aws_security_group" "db" {
  vpc_id = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "db_from_app" {
  security_group_id            = aws_security_group.db.id
  referenced_security_group_id = var.app_sg_id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_db_subnet_group" "main" {
  subnet_ids = var.subnet_ids
}

resource "aws_db_instance" "main" {
  identifier             = "shop-${var.env}"
  engine                 = "postgres"
  instance_class         = "db.t4g.medium"
  password               = var.db_password
  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.db.id]
}

resource "aws_elasticache_replication_group" "sessions" {
  replication_group_id = "sessions"
  node_type            = "cache.t4g.small"
  subnet_group_name    = aws_elasticache_subnet_group.main.name
  security_group_ids   = [aws_security_group.db.id]
}

resource "aws_elasticache_subnet_group" "main" {
  subnet_ids = var.subnet_ids
}
