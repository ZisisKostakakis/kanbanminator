resource "aws_lambda_function" "kanbanminator" {
  function_name = local.project_name
  role          = aws_iam_role.kanbanminator.arn
  package_type  = "Image"
  image_uri     = "${aws_ecr_repository.kanbanminator.repository_url}:${var.image_tag}"
  timeout       = 30
  memory_size   = 1024
  tags          = local.common_tags

  environment {
    variables = {
      DEMO_MODE       = "true"
      DATABASE_URL    = "sqlite:////tmp/pr_kanban.db"
      JWT_SECRET_KEY  = random_password.jwt_secret.result
      CORS_ORIGINS    = var.cors_origins
    }
  }

  lifecycle {
    ignore_changes = [image_uri]
  }
}

resource "aws_lambda_permission" "http_api" {
  statement_id  = "AllowHTTPApiInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.kanbanminator.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*"
}

resource "aws_lambda_permission" "ws_api" {
  statement_id  = "AllowWSApiInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.kanbanminator.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.ws.execution_arn}/*/*"
}
