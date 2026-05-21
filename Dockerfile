FROM public.ecr.aws/lambda/python:3.11

WORKDIR ${LAMBDA_TASK_ROOT}

COPY pyproject.toml ${LAMBDA_TASK_ROOT}/pyproject.toml

RUN pip install --no-cache-dir \
    "fastapi>=0.109.0" \
    "uvicorn[standard]>=0.27.0" \
    "sqlalchemy>=2.0.0" \
    "httpx>=0.26.0" \
    "python-dotenv>=1.0.0" \
    "pydantic>=2.0.0" \
    "authlib>=1.3.0" \
    "python-jose[cryptography]>=3.3.0" \
    "cryptography>=42.0.0" \
    "mangum>=0.17.0"

COPY backend/ ${LAMBDA_TASK_ROOT}/

ENV DATABASE_URL=sqlite:////tmp/pr_kanban.db
ENV DEMO_MODE=true

CMD ["lambda_handler.handler"]
