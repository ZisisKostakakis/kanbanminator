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
    Statement = [{
      Sid    = "AllowPushPull"
      Effect = "Allow"
      Principal = {
        AWS = "arn:aws:iam::${var.AWS_ACCOUNT_ID}:root"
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
    }]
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
