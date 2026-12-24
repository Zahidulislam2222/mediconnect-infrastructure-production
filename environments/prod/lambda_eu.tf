module "lambda_eu" {
  source = "../../modules/aws/lambda"

  providers = {
    aws = aws.eu
  }

  functions = {
    "mediconnect-cognito-triggers" = {
      runtime  = "nodejs22.x"
      timeout  = 30
      role_arn = "arn:aws:iam::950110266426:role/mediconnect-lambda-shared-role"
      environment_variables = {
        COGNITO_CLIENT_ID_EU_STAFF  = "7dj5pa9m7nbrp7qs2fgua0gjv2"
        COGNITO_CLIENT_ID_EU_ADMIN  = "2eqol49qt7ctig16vsheee496f"
        COGNITO_CLIENT_ID_EU_DOCTOR = "4cmi171ll8dds2cfu26obila9g"
      }
    }

    "mediconnect-ws-authorizer" = {
      memory_size = 256
      timeout     = 10
      role_arn    = "arn:aws:iam::950110266426:role/service-role/mediconnect-ws-authorizer-role-62a577ny"
      environment_variables = {
        TABLE_CHAT_CONNECTIONS = "mediconnect-chat-connections"
        PRIVACY_US_REGION      = "us-east-1"
        PRIVACY_EU_REGION      = "eu-central-1"
      }
    }

    "mediconnect-failover-proxy" = {
      role_arn    = "arn:aws:iam::950110266426:role/service-role/mediconnect-failover-proxy-role-jehbuy9v"
      memory_size = 256
      timeout     = 10
      # Records who is connected to the chat (the name is historical, see backend_v2/failover-proxy/index.mjs).
      environment_variables = {
        TABLE_CHAT_CONNECTIONS    = "mediconnect-chat-connections"
        WS_CONNECTION_ROW_SECONDS = "7500"
      }
    }

    "mediconnect-cleanup-recordings" = {
      role_arn = "arn:aws:iam::950110266426:role/service-role/mediconnect-cleanup-recordings-role-g9twqdgq"
      environment_variables = {
        TABLE_SESSIONS = "mediconnect-video-sessions"
      }
    }

    "mediconnect-auto-group-eu" = {
      role_arn = "arn:aws:iam::950110266426:role/service-role/mediconnect-auto-group-eu-role-ewcj2kcy"
      environment_variables = {
        DOCTOR_CLIENT_ID = "4cmi171ll8dds2cfu26obila9g"
      }
    }
  }
}
