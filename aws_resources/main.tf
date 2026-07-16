terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
  required_version = ">= 1.1.0"
}

provider "aws" {
  region = var.AWS_REGION
}

data "aws_caller_identity" "current" {}

locals {
  project_name = "kanbanminator"
  environment  = "dev"

  common_tags = {
    Project     = local.project_name
    Environment = local.environment
    ManagedBy   = "terraform"
  }
}

resource "random_password" "jwt_secret" {
  length  = 64
  special = false
}
