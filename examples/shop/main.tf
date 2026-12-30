terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

provider "aws" {
  region = var.region
}

module "network" {
  source   = "./modules/network"
  env      = var.env
  vpc_cidr = "10.0.0.0/16"
}

module "app" {
  source          = "./modules/app"
  env             = var.env
  vpc_id          = module.network.vpc_id
  public_subnets  = module.network.public_subnet_ids
  private_subnets = module.network.app_subnet_ids
  uploads_bucket  = aws_s3_bucket.uploads
  orders_queue    = aws_sqs_queue.orders
}

module "data" {
  source      = "./modules/data"
  env         = var.env
  vpc_id      = module.network.vpc_id
  subnet_ids  = module.network.data_subnet_ids
  app_sg_id   = module.app.security_group_id
  db_password = var.db_password
}
