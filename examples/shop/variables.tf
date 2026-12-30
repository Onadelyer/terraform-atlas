variable "region" {
  default = "eu-central-1"
}

variable "env" {
  default = "prod"
}

variable "db_password" {
  type      = string
  sensitive = true
}
