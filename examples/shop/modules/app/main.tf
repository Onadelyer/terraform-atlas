variable "env" {}
variable "vpc_id" {}
variable "public_subnets" {}
variable "private_subnets" {}
variable "uploads_bucket" {}
variable "orders_queue" {}

resource "aws_security_group" "lb" {
  vpc_id = var.vpc_id
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "app" {
  vpc_id = var.vpc_id
  ingress {
    from_port       = 8080
    to_port         = 8080
    protocol        = "tcp"
    security_groups = [aws_security_group.lb.id]
  }
}

resource "aws_lb" "public" {
  name            = "shop-${var.env}"
  subnets         = var.public_subnets
  security_groups = [aws_security_group.lb.id]
}

resource "aws_lb_target_group" "api" {
  port     = 8080
  protocol = "HTTP"
  vpc_id   = var.vpc_id
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.public.arn
  port              = 443
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

resource "aws_launch_template" "api" {
  image_id               = "ami-0abc"
  instance_type          = "t3.medium"
  vpc_security_group_ids = [aws_security_group.app.id]
  iam_instance_profile {
    name = aws_iam_instance_profile.api.name
  }
}

resource "aws_autoscaling_group" "api" {
  min_size            = 2
  max_size            = 6
  vpc_zone_identifier = var.private_subnets
  target_group_arns   = [aws_lb_target_group.api.arn]
  launch_template {
    id = aws_launch_template.api.id
  }
}

resource "aws_instance" "worker" {
  count                  = 3
  ami                    = "ami-0abc"
  instance_type          = "t3.small"
  root_block_device {
    volume_size = 30
  }
  subnet_id              = var.private_subnets[count.index % 2]
  vpc_security_group_ids = [aws_security_group.app.id]
  iam_instance_profile   = aws_iam_instance_profile.api.name
}

resource "aws_iam_role" "api" {
  assume_role_policy = "{}"
}

resource "aws_iam_instance_profile" "api" {
  role = aws_iam_role.api.name
}

resource "aws_iam_policy" "api" {
  policy = jsonencode({
    Statement = [
      { Action = ["s3:PutObject"], Effect = "Allow", Resource = "${var.uploads_bucket.arn}/*" },
      { Action = ["sqs:SendMessage"], Effect = "Allow", Resource = var.orders_queue.arn },
    ]
  })
}

resource "aws_iam_role_policy_attachment" "api" {
  role       = aws_iam_role.api.name
  policy_arn = aws_iam_policy.api.arn
}

output "security_group_id" {
  value = aws_security_group.app.id
}
