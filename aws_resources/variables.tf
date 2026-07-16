variable "AWS_ACCESS_KEY_ID" {
  type        = string
  description = "AWS access key ID"
  sensitive   = true
}

variable "AWS_SECRET_ACCESS_KEY" {
  type        = string
  description = "AWS secret access key"
  sensitive   = true
}

variable "AWS_ACCOUNT_ID" {
  type        = string
  description = "AWS account ID"
}

variable "AWS_REGION" {
  type        = string
  description = "AWS region for resources"
}

variable "image_tag" {
  type        = string
  description = "ECR image tag to deploy"
  default     = "latest"
}

variable "cors_origins" {
  type        = string
  description = "Comma-separated list of allowed CORS origins, passed to the backend as CORS_ORIGINS. Set this to the deployed frontend origin (e.g. https://kanbanminator.vercel.app) — a wildcard breaks credentialed requests in browsers."
  default     = "http://localhost:5173,http://localhost:3000"
}
