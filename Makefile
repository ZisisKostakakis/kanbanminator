include .env
export $(shell sed 's/=.*//' .env)

SHELL := /bin/bash
IMAGE_NAME := kanbanminator
ECR_URI := $(AWS_ACCOUNT_ID).dkr.ecr.$(AWS_REGION).amazonaws.com/$(IMAGE_NAME)

docker.login:
	aws ecr get-login-password --region $(AWS_REGION) | docker login --username AWS --password-stdin $(AWS_ACCOUNT_ID).dkr.ecr.$(AWS_REGION).amazonaws.com

build:
	DOCKER_DEFAULT_PLATFORM=linux/amd64 docker build --no-cache --platform linux/amd64 -t $(IMAGE_NAME):latest -f Dockerfile .

docker.tag:
	docker tag $(IMAGE_NAME):latest $(ECR_URI):latest

docker.push: docker.tag
	docker push $(ECR_URI):latest

build.and.push:
	docker buildx build --no-cache --platform linux/amd64 --provenance=false \
		-t $(ECR_URI):latest \
		-f Dockerfile . --push

lambda.update-code:
	aws lambda update-function-code --function-name "$(IMAGE_NAME)" \
		--image-uri "$(ECR_URI):latest"

terraform.init:
	cd aws_resources && terraform init

terraform.plan:
	cd aws_resources && terraform plan

terraform.apply:
	cd aws_resources && terraform apply

terraform.output:
	cd aws_resources && terraform output

deploy: docker.login build.and.push lambda.update-code

.PHONY: docker.login build docker.tag docker.push build.and.push lambda.update-code terraform.init terraform.plan terraform.apply terraform.output deploy
