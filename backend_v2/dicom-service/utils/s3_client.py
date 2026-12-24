import io
import boto3
from botocore.config import Config
from settings import required_resource_name

# Retry config to match your Node.js requestHandler logic
aws_config = Config(retries={'max_attempts': 3, 'mode': 'standard'})

def get_s3_client(region: str):
    target_region = 'eu-central-1' if region.upper() == 'EU' else 'us-east-1'
    return boto3.client('s3', region_name=target_region, config=aws_config)

def dicom_file(dataset) -> bytes:
    """The data set as a DICOM file, the way a viewer (and WADO-RS here) reads it back."""
    buffer = io.BytesIO()
    dataset.save_as(buffer, write_like_original=False)
    return buffer.getvalue()

def bucket_name(region: str) -> str:
    """The bucket of the scans. The patient service erases and exports from the same setting, so there is no second name for it."""
    base = required_resource_name("BUCKET_NAME_DICOM")
    return f"{base}-eu" if region.upper() in ("EU", "EU-CENTRAL-1") and not base.endswith("-eu") else base

def upload_to_s3(file_bytes: bytes, key: str, content_type: str, region: str) -> str:
    """Uploads bytes to S3 and returns the S3 URI."""
    s3 = get_s3_client(region)
    
    bucket = bucket_name(region)

    s3.put_object(
        Bucket=bucket,
        Key=key,
        Body=file_bytes,
        ContentType=content_type,
        ServerSideEncryption='AES256' # HIPAA At-Rest Encryption
    )
    
    return f"s3://{bucket}/{key}"
