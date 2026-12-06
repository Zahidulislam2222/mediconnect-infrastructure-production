
terraform {
  required_version = ">= 1.7.0" # removed blocks (kms-retired.tf)
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 3.0"
    }
  }
}

locals {
  default_tags = {
    Project     = "MediConnect"
    Environment = "prod"
    ManagedBy   = "Terraform"
  }
}

provider "aws" {
  region = var.aws_region
  default_tags { tags = local.default_tags }
}

provider "aws" {
  alias  = "us"
  region = "us-east-1"
  default_tags { tags = local.default_tags }
}

provider "aws" {
  alias  = "eu"
  region = "eu-central-1"
  default_tags { tags = local.default_tags }
}

provider "aws" {
  alias  = "us_west"
  region = "us-west-2"
  default_tags { tags = local.default_tags }
}

# Application Default Credentials of the person running Terraform (gcloud auth application-default login).
# The former gcp_key.json was a user-managed key of the runtime identity data-logger, which since 2026-12-04 holds
# only BigQuery and Vertex AI roles (T8-13) and can no longer manage this project.
provider "google" {
  project = var.gcp_project_id
  region  = var.gcp_region
}

provider "azurerm" {
  features {}
  subscription_id = var.azure_subscription_id
}
