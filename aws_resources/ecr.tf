resource "aws_ecr_repository" "kanbanminator" {
  name                 = local.project_name
  image_tag_mutability = "MUTABLE"
  force_delete         = false
  tags                 = local.common_tags
}

resource "aws_ecr_repository_policy" "kanbanminator" {
  repository = aws_ecr_repository.kanbanminator.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowPushPull"
        Effect = "Allow"
        Principal = {
          AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"
        }
        Action = sort([
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:CompleteLayerUpload",
          "ecr:GetDownloadUrlForLayer",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart"
        ])
      },
      # Lambda re-pulls the image as the service principal when reactivating
      # an idle container function; without this grant the function gets
      # stuck Inactive ("does not have permission to access the specified image").
      {
        Sid    = "LambdaECRImageRetrieval"
        Effect = "Allow"
        Principal = {
          Service = "lambda.amazonaws.com"
        }
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer"
        ]
        Condition = {
          StringLike = {
            "aws:sourceArn" = "arn:aws:lambda:${var.AWS_REGION}:${data.aws_caller_identity.current.account_id}:function:${local.project_name}"
          }
        }
      }
    ]
  })
}

resource "aws_ecr_lifecycle_policy" "kanbanminator" {
  repository = aws_ecr_repository.kanbanminator.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep last 3 images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 3
        }
        action = {
          type = "expire"
        }
      }
    ]
  })
}
