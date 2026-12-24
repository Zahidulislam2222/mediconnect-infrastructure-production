module "lambda_us" {
  source = "../../modules/aws/lambda"

  providers = {
    aws = aws.us
  }

  functions = {
    "mediconnect-cognito-triggers" = {
      runtime  = "nodejs22.x"
      timeout  = 30
      role_arn = "arn:aws:iam::950110266426:role/mediconnect-lambda-shared-role"
      environment_variables = {
        COGNITO_CLIENT_ID_US_ADMIN  = "3makppltr8e6eaanjab3e1lkh0"
        COGNITO_CLIENT_ID_US_STAFF  = "1rjvst6bo1o2sum28o4pvkf378"
        COGNITO_CLIENT_ID_US_DOCTOR = "6nsqer529j4c8gc688vflosomk"
      }
    }

    "mediconnect-ws-authorizer" = {
      memory_size = 256
      timeout     = 10
      role_arn    = "arn:aws:iam::950110266426:role/service-role/mediconnect-ws-authorizer-role-5u712lso"
      environment_variables = {
        TABLE_CHAT_CONNECTIONS = "mediconnect-chat-connections"
        PRIVACY_US_REGION      = "us-east-1"
        PRIVACY_EU_REGION      = "eu-central-1"
      }
    }

    "mediconnect-failover-proxy" = {
      role_arn    = "arn:aws:iam::950110266426:role/service-role/mediconnect-failover-proxy-role-enf1d6hy"
      memory_size = 256
      timeout     = 10
      # Records who is connected to the chat (the name is historical, see backend_v2/failover-proxy/index.mjs).
      environment_variables = {
        TABLE_CHAT_CONNECTIONS    = "mediconnect-chat-connections"
        WS_CONNECTION_ROW_SECONDS = "7500"
      }
    }

    "mediconnect-cleanup-recordings" = {
      role_arn = "arn:aws:iam::950110266426:role/service-role/mediconnect-cleanup-recordings-role-i088yo9g"
      environment_variables = {
        TABLE_SESSIONS = "mediconnect-video-sessions"
      }
    }

    "mediconnect-auto-group-us" = {
      role_arn = "arn:aws:iam::950110266426:role/service-role/mediconnect-auto-group-us-role-msj8mvre"
      environment_variables = {
        DOCTOR_CLIENT_ID = "6nsqer529j4c8gc688vflosomk"
      }
    }
  }
}
