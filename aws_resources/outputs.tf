output "ecr_repository_url" {
  value       = aws_ecr_repository.kanbanminator.repository_url
  description = "ECR repository URL for pushing Lambda container images"
}

output "http_api_url" {
  value       = aws_apigatewayv2_stage.http_default.invoke_url
  description = "Base URL for the HTTP API"
}

output "lambda_function_name" {
  value       = aws_lambda_function.kanbanminator.function_name
  description = "Lambda function name (for update-function-code)"
}
