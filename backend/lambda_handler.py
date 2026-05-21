"""AWS Lambda entry point. Wraps the FastAPI app with Mangum for API Gateway."""

from mangum import Mangum

from main import app

handler = Mangum(app, lifespan="on")
