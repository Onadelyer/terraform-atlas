resource "aws_s3_bucket" "uploads" {
  bucket = "shop-${var.env}-uploads"
}

resource "aws_s3_bucket_versioning" "uploads" {
  bucket = aws_s3_bucket.uploads.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_sqs_queue" "orders" {
  name = "shop-orders"
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.orders_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue" "orders_dlq" {
  name = "shop-orders-dlq"
}

resource "aws_dynamodb_table" "receipts" {
  name         = "receipts"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"
}

resource "aws_lambda_function" "fulfil" {
  function_name = "shop-fulfil"
  runtime       = "nodejs22.x"
  handler       = "index.handler"
  role          = aws_iam_role.fulfil.arn
  environment {
    variables = { TABLE = aws_dynamodb_table.receipts.name }
  }
}

resource "aws_lambda_event_source_mapping" "orders" {
  event_source_arn = aws_sqs_queue.orders.arn
  function_name    = aws_lambda_function.fulfil.arn
}

resource "aws_iam_role" "fulfil" {
  name               = "shop-fulfil"
  assume_role_policy = "{}"
}

data "aws_iam_policy_document" "fulfil" {
  statement {
    actions   = ["dynamodb:PutItem"]
    resources = [aws_dynamodb_table.receipts.arn]
  }
  statement {
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage"]
    resources = [aws_sqs_queue.orders.arn]
  }
}

resource "aws_iam_role_policy" "fulfil" {
  role   = aws_iam_role.fulfil.id
  policy = data.aws_iam_policy_document.fulfil.json
}
